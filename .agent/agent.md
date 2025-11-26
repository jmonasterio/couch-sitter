# Agent Guidelines for Couch-Sitter

## Critical Rules

### Database Name
**NEVER** make the database name configurable. It MUST always be hardcoded to `'couch-sitter'`.

**Why:** The database name is part of the application's architecture. Making it configurable would:
- Break the proxy's routing logic
- Cause confusion about which database to use
- Lead to bugs where the database name is empty or incorrect

**Implementation:**
```javascript
// ✅ CORRECT - Always hardcode
const dbName = 'couch-sitter';
const remoteDB = new PouchDB(`${baseUrl}/${dbName}`, options);

// ❌ WRONG - Never make configurable
const dbName = this.options.databaseName; // NO!
```

### URL Validation
**ALWAYS** validate that `baseUrl` is not empty before constructing the remote DB URL.

**Why:** An empty `baseUrl` results in URLs like `//<database>` which causes 403 errors.

**Implementation:**
```javascript
// ✅ CORRECT - Validate after cleanup
let baseUrl = couchDbUrl.replace(/\/$/, '').trim();
if (!baseUrl || baseUrl === '') {
    console.error('[setupSync] Empty CouchDB URL');
    return false;
}

// ❌ WRONG - No validation
let baseUrl = couchDbUrl.replace(/\/$/, '');
const remoteDB = new PouchDB(`${baseUrl}/${dbName}`); // Could be //couch-sitter
```

### PouchDB Sync Configuration
**ALWAYS** use `live: true, retry: true` for continuous sync. See [pouchdb-sync-guide.md](pouchdb-sync-guide.md) for details.

**Why:** Using `live: false` causes infinite polling loops because PouchDB keeps checking for changes even after sync is complete.

## Code Patterns

### Setting up PouchDB Sync
Always follow this pattern:
1. Validate and clean the base URL
2. Hardcode database name to 'couch-sitter'
3. Construct full URL: `${baseUrl}/${dbName}`
4. Use `live: true, retry: true` for continuous sync
5. Handle all sync events (`change`, `paused`, `active`, `error`)

## Common Mistakes to Avoid

1. ❌ Stripping `/couch-sitter` from user URLs
2. ❌ Making database name configurable
3. ❌ Allowing empty database names
4. ❌ Using `live: false` (causes infinite loops)
5. ❌ Not handling sync events properly

## Testing Checklist

When making changes to sync/database code:
- [ ] Verify requests include `/couch-sitter/` in the path
- [ ] Check proxy logs show `GET /couch-sitter/_local/...` not `GET //_local/...`
- [ ] Confirm database name is hardcoded, not from user input
- [ ] Verify sync uses `live: true, retry: true`
- [ ] Test offline/online transitions
