#!/usr/bin/env node
/**
 * Bring Shopping List CLI
 * Requires: bring-shopping npm package
 * Usage: node bring-cli.js <command> [args]
 *
 * The password never goes on the command line. It comes from the BRING_PASSWORD environment
 * variable, a hidden prompt, or stdin (--password-stdin).
 */

const BringApi = require('bring-shopping');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { SecretInputError, resolveSecret } = require('./secret-input');

const EMAIL_ENV = 'BRING_EMAIL';
const PASSWORD_ENV = 'BRING_PASSWORD';
const PASSWORD_HELP = `No Bring password available. Set the ${PASSWORD_ENV} environment variable, run `
  + 'configure yourself in a terminal to get a hidden prompt, or pipe the password in with --password-stdin. '
  + 'Never put the password on the command line or in chat.';

const CONFIG_DIR = path.join(os.homedir(), '.openclaw', 'bring');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const TOKEN_FILE = path.join(CONFIG_DIR, 'token.json');


// Load or create config
// config.json can hold the Bring password and token.json the session tokens, so both are kept
// readable by the owner only: the folder is 0700, the files 0600. On Linux and macOS a file left
// with looser permissions by an older version is tightened before it is read or rewritten; a new
// file is created 0600 from the start. On Windows these modes don't apply (the files get the user
// profile folder's permissions).
const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;

function tightenIfPresent(file, mode) {
  try {
    if ((fs.statSync(file).mode & 0o777) !== mode) fs.chmodSync(file, mode);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function writePrivate(file, text) {
  tightenIfPresent(file, PRIVATE_FILE);
  fs.writeFileSync(file, text, { mode: PRIVATE_FILE });
  fs.chmodSync(file, PRIVATE_FILE);
}

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  }
  return { email: null, password: null, defaultListUuid: null };
}

function saveConfig(config) {
  writePrivate(CONFIG_FILE, JSON.stringify(config, null, 2));
}

const cacheEmail = (email) => String(email).trim().toLowerCase();

// Node's file-system errors carry `syscall` and `code` (EACCES, ENOSPC, EISDIR, ...); errors from
// the Bring library do not. Local failures get their own fixed message, so a permissions or disk
// problem is never reported as a login or network error (and no path or value is printed).
const isLocalFsError = (e) => Boolean(e) && typeof e.syscall === 'string' && typeof e.code === 'string';
const LOCAL_FS_MSG = 'Error: could not read or write the local Bring files in ~/.openclaw/bring '
  + '(check the folder permissions and free disk space).';

// Token caching to avoid re-login on every command. The cache records which account it belongs
// to (the email, lowercased; nothing derived from the password), so a cache from another account,
// for example after BRING_EMAIL changes, or an older cache without an email is not reused.
function loadTokenCache(email) {
  if (fs.existsSync(TOKEN_FILE)) {
    try {
      const cache = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
      if (!cache.email || cache.email !== cacheEmail(email)) return null;
      // Tokens valid for ~30 days; treat as expired after 7 days for safety
      if (cache.savedAt && (Date.now() - cache.savedAt) < 7 * 24 * 60 * 60 * 1000) {
        return cache;
      }
    } catch (_) { /* stale cache, ignore */ }
  }
  return null;
}

function saveTokenCache(email, uuid, bearerToken, refreshToken) {
  writePrivate(TOKEN_FILE, JSON.stringify({
    email: cacheEmail(email),
    uuid,
    bearerToken,
    refreshToken,
    savedAt: Date.now()
  }, null, 2));
}

function clearTokenCache() {
  try { fs.unlinkSync(TOKEN_FILE); } catch (_) { /* ok if missing */ }
}

/**
 * Parse `configure [email] [--password-stdin]`. A second positional argument used to be the
 * password: it is refused, and neither argument is ever echoed.
 */
function parseConfigureArgs(args) {
  const out = { email: null, passwordStdin: false };
  const positional = [];
  for (const a of args) {
    if (!a.startsWith('--')) { positional.push(a); continue; }
    if (a === '--password-stdin') { out.passwordStdin = true; continue; } // exact match only
    // Messages are fixed text and name only options this CLI defines, never what was typed.
    const name = a.split('=')[0];
    if (/pass/i.test(name)) {
      const what = name === '--password-stdin' ? '--password-stdin takes no value.' : 'Password options are not supported.';
      throw new SecretInputError(`${what} The password is never passed as an argument; `
        + `set ${PASSWORD_ENV} or use --password-stdin.`);
    }
    throw new SecretInputError('Unknown option. Usage: configure [email] [--password-stdin]');
  }
  if (positional.length > 1) {
    throw new SecretInputError('The password is no longer accepted as an argument. Usage: configure [email] '
      + `[--password-stdin]. Set ${PASSWORD_ENV}, run configure in a terminal for a hidden prompt, or use --password-stdin.`);
  }
  out.email = positional[0] || null;
  return out;
}

function promptVisible(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, answer => { rl.close(); resolve(answer.trim()); });
  });
}

// Strict shapes for values that are stored or used to build a request. bring-shopping 2.0.1 puts
// list UUIDs and locales into URLs and item names into a form body without encoding them.
const EMAIL_SHAPE = /^(?=.{3,254}$)[A-Za-z0-9.!#$'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCALE_SHAPE = /^[a-z]{2}-[A-Z]{2}$/;
// Item names and notes: plain text, no control characters, and none of & = % + (they would change
// the unencoded form body that bring-shopping sends).
const ITEM_SHAPE = /^[^\u0000-\u001f\u007f&=%+]{1,100}$/;

const isEmail = (v) => typeof v === 'string' && EMAIL_SHAPE.test(v);

// Email: argument > BRING_EMAIL > prompt (terminal only). The email is not a secret. A blank
// BRING_EMAIL counts as unset, as it does at runtime.
async function resolveEmail(argEmail) {
  let email = null;
  if (argEmail) email = argEmail;
  else if (process.env[EMAIL_ENV] && process.env[EMAIL_ENV].trim() !== '') email = process.env[EMAIL_ENV];
  else if (process.stdin.isTTY) email = (await promptVisible('Bring email: ')) || null;
  if (!email) {
    throw new SecretInputError(`No Bring email. Pass it as the argument (configure you@example.com) or set ${EMAIL_ENV}.`);
  }
  if (!isEmail(email)) throw new SecretInputError('That is not a valid email address.');
  return email;
}

/**
 * Check the positional values of a list command before any login or request. Only values that are
 * present are checked; missing ones get the usage text later. Returns a fixed message or null.
 */
function checkCommandArgs(command, args, config) {
  const uuid = (v) => v === undefined || UUID_SHAPE.test(v);
  const locale = (v) => v === undefined || LOCALE_SHAPE.test(v);
  const item = (v) => v === undefined || ITEM_SHAPE.test(v);
  const note = (v) => v === undefined || v === '' || ITEM_SHAPE.test(v);
  const UUID_MSG = 'Error: <listUuid> must be a list UUID (see: lists).';
  const LOCALE_MSG = 'Error: <locale> must look like de-DE or en-US.';
  const ITEM_MSG = 'Error: <item> and [note] must be 1-100 characters of plain text without & = % +.';
  const [a0, a1, a2, a3] = args;
  switch (command) {
    case 'catalog': case 'translations':
      return locale(a0) ? null : LOCALE_MSG;
    case 'smartadd':
      if (!uuid(a0)) return UUID_MSG;
      if (!locale(a2)) return LOCALE_MSG;
      return item(a1) && note(a3) ? null : ITEM_MSG;
    case 'add':
      if (!uuid(a0)) return UUID_MSG;
      return item(a1) && note(a2) ? null : ITEM_MSG;
    case 'remove':
      if (!uuid(a0)) return UUID_MSG;
      return item(a1) ? null : ITEM_MSG;
    case 'items': case 'details':
      if (!uuid(a0 ?? config.defaultListUuid ?? undefined)) {
        return a0 === undefined ? 'Error: defaultListUuid in config.json is not a list UUID. Run setdefault again.' : UUID_MSG;
      }
      return null;
    case 'setdefault': case 'detectlang': case 'getlang':
      return uuid(a0) ? null : UUID_MSG;
    case 'setlang':
      if (!uuid(a0)) return UUID_MSG;
      return locale(a1) ? null : LOCALE_MSG;
    default:
      return null;
  }
}

// Detect list language from existing items
async function detectListLanguage(bring, listUuid) {
  try {
    const items = await bring.getItems(listUuid);
    const allItems = [...(items.purchase || []), ...(items.recently || [])];
    
    if (allItems.length === 0) {
      return null; // No items to detect from
    }

    // Try each locale to see which has most matches
    const locales = ['it-IT', 'es-ES', 'en-US', 'de-DE', 'fr-FR'];
    let bestMatch = { locale: 'en-US', score: 0 };

    for (const locale of locales) {
      const catalog = await bring.loadCatalog(locale);
      const catalogNames = new Set(catalog.map(item => item.name.toLowerCase()));
      
      let score = 0;
      for (const item of allItems) {
        if (catalogNames.has(item.toLowerCase())) {
          score++;
        }
      }

      if (score > bestMatch.score) {
        bestMatch = { locale, score };
      }
    }

    return bestMatch.score > 0 ? bestMatch.locale : null;
  } catch (e) {
    return null;
  }
}

// bring-shopping's loadLists() returns { lists: [{ listUuid, name, theme }] }. Only those three
// fields are printed, so nothing else the API might add to a list (members, settings) reaches the
// agent. The CLI reads lists and items only: it never calls the list-members or invitations APIs.
function listSummaries(resp) {
  const lists = Array.isArray(resp) ? resp : (resp && Array.isArray(resp.lists) ? resp.lists : []);
  return lists
    .filter(l => l && typeof l.listUuid === 'string' && typeof l.name === 'string')
    .map(l => ({ listUuid: l.listUuid, name: l.name, theme: l.theme }));
}

async function main() {
  const command = process.argv[2];
  const args = process.argv.slice(3);
  // Inside main(), so a failure here (for example ~/.openclaw being a file) reaches the fixed-text
  // local-file handler instead of printing a raw error with an absolute path.
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: PRIVATE_DIR });
  tightenIfPresent(CONFIG_DIR, PRIVATE_DIR);
  tightenIfPresent(CONFIG_FILE, PRIVATE_FILE);
  tightenIfPresent(TOKEN_FILE, PRIVATE_FILE);

  if (!command) {
    console.error('Usage: node bring-cli.js <command> [args]');
    console.error('\nCommands:');
    console.error('  configure [email] [--password-stdin]   - Set up Bring credentials (password from');
    console.error('                                           BRING_PASSWORD, a hidden prompt or stdin)');
    console.error('  renew                                  - Force re-login (refresh token cache)');
    console.error('  lists                                  - Show all shopping lists');
    console.error('  findlist <name>                        - Find list by name (partial match)');
    console.error('  items [listUuid]                       - Show items in a list');
    console.error('  add <listUuid> <item> [note]           - Add item to list (custom name)');
    console.error('  smartadd <listUuid> <item> [locale] [note] - Add with icon support (locale-aware)');
    console.error('  remove <listUuid> <item>               - Remove item from list');
    console.error('  details [listUuid]                     - Show item details');
    console.error('  catalog [locale]                       - Get item catalog (default: en-US)');
    console.error('  translations [locale]                  - Get translations (default: en-US)');
    console.error('  setdefault <listUuid>                  - Set default list');
    console.error('  detectlang <listUuid>                  - Auto-detect list language');
    console.error('  setlang <listUuid> <locale>            - Manually set list language');
    console.error('  getlang <listUuid>                     - Get list language (cached or detected)');
    console.error('\nSupported locales: en-US, it-IT, es-ES, de-DE, fr-FR');
    process.exit(1);
  }

  const config = loadConfig();

  // Handle configure command without requiring login
  if (command === 'configure') {
    let email;
    let secret;
    try {
      const opts = parseConfigureArgs(args);
      email = await resolveEmail(opts.email);
      secret = await resolveSecret({
        envName: PASSWORD_ENV,
        useStdin: opts.passwordStdin,
        promptText: 'Bring password (input hidden): ',
        missingHelp: PASSWORD_HELP
      });
    } catch (e) {
      if (!(e instanceof SecretInputError)) throw e;
      console.error(`✗ ${e.message}`);
      process.exit(2);
    }
    // Test the login first; the stored config only changes once it succeeds, so a wrong
    // BRING_PASSWORD or a temporary outage never replaces working stored credentials.
    let bring;
    try {
      bring = new BringApi({ mail: email, password: secret.value });
      await bring.login();
    } catch (e) {
      // bring-shopping's error messages can carry request values (email, item names, notes), so
      // only fixed text is printed for library errors.
      console.error('✗ Login failed (wrong email or password, or Bring is unreachable). The stored configuration was not changed.');
      process.exit(1);
    }
    config.email = email;
    // A password that lives in the environment is not copied to disk.
    config.password = secret.source === 'env' ? null : secret.value;
    saveConfig(config);
    if (secret.source === 'env') {
      console.error(`Password taken from ${PASSWORD_ENV} and not stored; keep ${PASSWORD_ENV} set for future logins.`);
    }
    console.log(`✓ Successfully configured and logged in as ${bring.name}`);
    return;
  }

  // All other commands require credentials: environment first, then the stored config. A blank
  // or whitespace-only variable counts as unset, as it does during configure.
  const fromEnv = (name) => {
    const v = process.env[name];
    return v !== undefined && v.trim() !== '' ? v : null;
  };
  const email = fromEnv(EMAIL_ENV) || config.email;
  const password = fromEnv(PASSWORD_ENV) || config.password;
  if (!email || !password) {
    console.error(`Error: Not configured. Set ${EMAIL_ENV}/${PASSWORD_ENV}, or run configure yourself in a terminal: `
      + 'node bring-cli.js configure you@example.com');
    process.exit(1);
  }
  if (!isEmail(email)) {
    console.error(`Error: the Bring email (${EMAIL_ENV} or config.json) is not a valid email address.`);
    process.exit(1);
  }
  // Values for list commands are checked before any login or request.
  const argError = checkCommandArgs(command, args, config);
  if (argError) {
    console.error(argError);
    process.exit(1);
  }

  const bring = new BringApi({ mail: email, password });
  
  // Try cached token first
  const tokenCache = loadTokenCache(email);
  if (tokenCache) {
    bring.uuid = tokenCache.uuid;
    bring.bearerToken = tokenCache.bearerToken;
    bring.refreshToken = tokenCache.refreshToken;
    bring.headers['X-BRING-USER-UUID'] = bring.uuid;
    bring.headers['Authorization'] = `Bearer ${bring.bearerToken}`;
    bring.putHeaders = {
      ...bring.headers,
      ...{ 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }
    };
  } else {
    try {
      await bring.login();
    } catch (e) {
      console.error('Login failed (wrong email or password, or Bring is unreachable). Run configure again if the password changed.');
      process.exit(1);
    }
    try {
      saveTokenCache(email, bring.uuid, bring.bearerToken, bring.refreshToken);
    } catch (e) {
      if (!isLocalFsError(e)) throw e;
      // The command can still run with this session; it just logs in again next time.
      console.error('Warning: the session could not be cached in ~/.openclaw/bring (permissions or disk space).');
    }
  }

  try {
    switch (command) {
      case 'renew': {
        clearTokenCache();
        await bring.login();
        saveTokenCache(email, bring.uuid, bring.bearerToken, bring.refreshToken);
        console.log(`✓ Token renewed, logged in as ${bring.name}`);
        break;
      }

      case 'lists': {
        const lists = listSummaries(await bring.loadLists());
        console.log(JSON.stringify({ lists }, null, 2));
        break;
      }

      case 'findlist': {
        const searchName = args[0];
        if (!searchName) {
          console.error('Usage: findlist <list-name>');
          process.exit(1);
        }
        const lists = listSummaries(await bring.loadLists());
        const matches = lists.filter(list => 
          list.name.toLowerCase().includes(searchName.toLowerCase())
        );
        if (matches.length === 0) {
          console.error('No lists found matching that name.');
          process.exit(1);
        }
        console.log(JSON.stringify(matches, null, 2));
        break;
      }

      case 'catalog': {
        const locale = args[0] || 'en-US';
        const catalog = await bring.loadCatalog(locale);
        console.log(JSON.stringify(catalog, null, 2));
        break;
      }

      case 'translations': {
        const locale = args[0] || 'en-US';
        const translations = await bring.loadTranslations(locale);
        console.log(JSON.stringify(translations, null, 2));
        break;
      }

      case 'smartadd': {
        const listUuid = args[0];
        const searchTerm = args[1];
        const locale = args[2] || 'en-US';
        const specification = args[3] || '';
        
        if (!listUuid || !searchTerm) {
          console.error('Usage: smartadd <listUuid> <search-term> [locale] [note]');
          process.exit(1);
        }

        // Load catalog for the specified locale
        const catalogData = await bring.loadCatalog(locale);
        
        // Flatten catalog sections into a single array of items
        const allItems = [];
        if (catalogData.catalog && catalogData.catalog.sections) {
          for (const section of catalogData.catalog.sections) {
            if (section.items) {
              allItems.push(...section.items);
            }
          }
        }
        
        // Find matching item in catalog (case-insensitive search)
        const searchLower = searchTerm.toLowerCase();
        const match = allItems.find(item => 
          item.name.toLowerCase() === searchLower ||
          item.name.toLowerCase().includes(searchLower)
        );

        if (!match) {
          console.error('Item not found in the catalog for that locale.');
          console.error('Try using the exact catalog name or use "add" for custom items');
          process.exit(1);
        }

        // Add using the catalog name (ensures icon appears)
        await bring.saveItem(listUuid, match.name, specification);
        console.log(`✓ Added "${match.name}" to list (locale: ${locale})`);
        break;
      }

      case 'items': {
        const listUuid = args[0] || config.defaultListUuid;
        if (!listUuid) {
          console.error('Error: listUuid required or set a default list');
          process.exit(1);
        }
        const items = await bring.getItems(listUuid);
        console.log(JSON.stringify(items, null, 2));
        break;
      }

      case 'add': {
        const listUuid = args[0];
        const itemName = args[1];
        const specification = args[2] || '';
        if (!listUuid || !itemName) {
          console.error('Usage: add <listUuid> <item> [note]');
          process.exit(1);
        }
        await bring.saveItem(listUuid, itemName, specification);
        console.log(`✓ Added "${itemName}" to list`);
        break;
      }

      case 'remove': {
        const listUuid = args[0];
        const itemName = args[1];
        if (!listUuid || !itemName) {
          console.error('Usage: remove <listUuid> <item>');
          process.exit(1);
        }
        await bring.moveToRecentList(listUuid, itemName);
        console.log(`✓ Removed "${itemName}" from list`);
        break;
      }

      case 'details': {
        const listUuid = args[0] || config.defaultListUuid;
        if (!listUuid) {
          console.error('Error: listUuid required or set a default list');
          process.exit(1);
        }
        const details = await bring.getItemsDetails(listUuid);
        console.log(JSON.stringify(details, null, 2));
        break;
      }

      case 'setdefault': {
        const listUuid = args[0];
        if (!listUuid) {
          console.error('Usage: setdefault <listUuid>');
          process.exit(1);
        }
        config.defaultListUuid = listUuid;
        saveConfig(config);
        console.log(`✓ Set default list to ${listUuid}`);
        break;
      }

      case 'detectlang': {
        const listUuid = args[0];
        if (!listUuid) {
          console.error('Usage: detectlang <listUuid>');
          process.exit(1);
        }
        console.log('Detecting list language...');
        const detectedLocale = await detectListLanguage(bring, listUuid);
        if (detectedLocale) {
          console.log(JSON.stringify({ listUuid, locale: detectedLocale }, null, 2));
        } else {
          console.log('Could not detect language (empty list or no matches)');
        }
        break;
      }

      case 'setlang': {
        const listUuid = args[0];
        const locale = args[1];
        if (!listUuid || !locale) {
          console.error('Usage: setlang <listUuid> <locale>');
          process.exit(1);
        }
        if (!config.listLanguages) {
          config.listLanguages = {};
        }
        config.listLanguages[listUuid] = locale;
        saveConfig(config);
        console.log(`✓ Set language for list ${listUuid} to ${locale}`);
        break;
      }

      case 'getlang': {
        const listUuid = args[0];
        if (!listUuid) {
          console.error('Usage: getlang <listUuid>');
          process.exit(1);
        }
        
        // Check cached language
        if (config.listLanguages && config.listLanguages[listUuid]) {
          console.log(JSON.stringify({ 
            listUuid, 
            locale: config.listLanguages[listUuid],
            source: 'cached'
          }, null, 2));
        } else {
          // Auto-detect
          const detectedLocale = await detectListLanguage(bring, listUuid);
          if (detectedLocale) {
            console.log(JSON.stringify({ 
              listUuid, 
              locale: detectedLocale,
              source: 'detected'
            }, null, 2));
          } else {
            console.log('No language set and could not auto-detect');
            process.exit(1);
          }
        }
        break;
      }

      default:
        console.error('Unknown command. Run without arguments for usage.');
        process.exit(1);
    }
  } catch (e) {
    if (isLocalFsError(e)) {
      console.error(LOCAL_FS_MSG);
      process.exit(1);
    }
    // Fixed text: the library's message can repeat the item name, note or list UUID.
    console.error(`Error: the Bring request for "${command}" failed (unknown list, network error, or the session expired: try renew).`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(isLocalFsError(e) ? LOCAL_FS_MSG : 'Error: unexpected failure.');
  process.exit(1);
});
