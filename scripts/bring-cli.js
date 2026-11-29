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

// Ensure config directory exists
if (!fs.existsSync(CONFIG_DIR)) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

// Load or create config
function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  }
  return { email: null, password: null, defaultListUuid: null };
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

const cacheEmail = (email) => String(email).trim().toLowerCase();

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
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({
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
    const name = a.split('=')[0]; // never print what follows "="
    if (/pass/i.test(name)) {
      const what = name === '--password-stdin' ? `${name} takes no value.` : `${name} is not supported.`;
      throw new SecretInputError(`${what} The password is never passed as an argument; `
        + `set ${PASSWORD_ENV} or use --password-stdin.`);
    }
    throw new SecretInputError(`Unknown option ${name}.`);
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

// Email: argument > BRING_EMAIL > prompt (terminal only). The email is not a secret.
async function resolveEmail(argEmail) {
  if (argEmail) return argEmail;
  if (process.env[EMAIL_ENV]) return process.env[EMAIL_ENV];
  if (process.stdin.isTTY) {
    const email = await promptVisible('Bring email: ');
    if (email) return email;
  }
  throw new SecretInputError(`No Bring email. Pass it as the argument (configure you@example.com) or set ${EMAIL_ENV}.`);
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

async function main() {
  const command = process.argv[2];
  const args = process.argv.slice(3);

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
    config.email = email;
    // A password that lives in the environment is not copied to disk.
    config.password = secret.source === 'env' ? null : secret.value;
    saveConfig(config);
    if (secret.source === 'env') {
      console.error(`Password taken from ${PASSWORD_ENV} and not stored; keep ${PASSWORD_ENV} set for future logins.`);
    }

    // Test login
    try {
      const bring = new BringApi({ mail: config.email, password: secret.value });
      await bring.login();
      console.log(`✓ Successfully configured and logged in as ${bring.name}`);
    } catch (e) {
      console.error(`✗ Login failed: ${e.message}`);
      process.exit(1);
    }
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
      saveTokenCache(email, bring.uuid, bring.bearerToken, bring.refreshToken);
    } catch (e) {
      console.error(`Login error: ${e.message}`);
      process.exit(1);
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
        const lists = await bring.loadLists();
        console.log(JSON.stringify(lists, null, 2));
        break;
      }

      case 'findlist': {
        const searchName = args[0];
        if (!searchName) {
          console.error('Usage: findlist <list-name>');
          process.exit(1);
        }
        const lists = await bring.loadLists();
        const matches = lists.filter(list => 
          list.name.toLowerCase().includes(searchName.toLowerCase())
        );
        if (matches.length === 0) {
          console.error(`No lists found matching "${searchName}"`);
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
          console.error(`Item "${searchTerm}" not found in ${locale} catalog`);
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
        console.error(`Unknown command: ${command}`);
        process.exit(1);
    }
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
