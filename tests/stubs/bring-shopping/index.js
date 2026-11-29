'use strict';
// Test stand-in for the bring-shopping package, found through NODE_PATH. No network access.
// Every constructor call is appended to $BRING_STUB_FILE so tests can check which credentials
// the CLI handed to the library; every login() call is appended to $BRING_STUB_FILE.login.
const fs = require('fs');

class BringApi {
  constructor(opts) {
    fs.appendFileSync(process.env.BRING_STUB_FILE, JSON.stringify({ mail: opts.mail, password: opts.password }) + '\n');
    this.mail = opts.mail;
    this.password = opts.password;
    this.headers = {};
  }

  async login() {
    fs.appendFileSync(`${process.env.BRING_STUB_FILE}.login`, JSON.stringify({ mail: this.mail }) + '\n');
    if (this.password === 'wrong') throw new Error('login failed');
    this.name = 'Test User';
    this.uuid = 'user-uuid';
    this.bearerToken = 'bearer';
    this.refreshToken = 'refresh';
  }

  async loadLists() { return [{ listUuid: 'list-1', name: 'Groceries' }]; }

  async saveItem() { return {}; }
}

module.exports = BringApi;
