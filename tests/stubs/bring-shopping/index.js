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

  // Same shape as bring-shopping 2.x ({ lists: [...] }), plus a field the CLI must not print.
  async loadLists() {
    return { lists: [
      { listUuid: 'list-1', name: 'Groceries', theme: 'home', users: [{ name: 'Member', email: 'member-sentinel@example.com' }] },
      { listUuid: 'list-2', name: 'Hardware', theme: 'diy' }
    ] };
  }

  // Calls the CLI must never make: recorded so tests can assert they stay unused.
  async getAllUsersFromList() { fs.appendFileSync(`${process.env.BRING_STUB_FILE}.forbidden`, 'users\n'); return { users: [] }; }
  async getPendingInvitations() { fs.appendFileSync(`${process.env.BRING_STUB_FILE}.forbidden`, 'invitations\n'); return {}; }

  // Like bring-shopping, a failed save puts the request values into the error message.
  async saveItem(listUuid, item, spec) {
    if (String(item).startsWith('FailItem')) throw new Error(`Cannot save item ${item} (${spec}) to ${listUuid}: 500`);
    return {};
  }
  async getItems() { return { uuid: 'list', status: 'SHARED', purchase: [], recently: [] }; }
  async getItemsDetails() { return []; }
}

module.exports = BringApi;
