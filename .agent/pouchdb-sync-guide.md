# PouchDB Sync Guide

## Key Concepts & Configuration

### Replication vs. Sync

- `replicate.to()` / `replicate.from()` are **one-way** (push or pull) operations
- `sync()` is a convenience for **bidirectional replication**: it sets up both push and pull

### Options

- **`live`**: if `true`, keep syncing continuously
- **`retry`**: only meaningful if `live` is `true`; will retry on failure with exponential backoff
- **`filter`, `doc_ids`, `query_params`, `style`**: for more control over which docs replicate
- **Event listeners**: you can observe `change`, `paused`, `active`, `error`, `denied`, etc.

### Error and Conflict Handling

- If the network drops, `retry: true` allows PouchDB to pause and resume
- Conflicts are stored (like a revision tree), and you need an application-level strategy to resolve them
- Use filtered replication or views if you want to limit which documents sync, or control direction

### CORS / Server Setup

- On the CouchDB (or compatible) server side, ensure CORS is enabled if syncing from browser
- Remote URL must speak the CouchDB replication protocol

## JavaScript Examples

### Basic Two-Way Live Sync with Retry

```javascript
import PouchDB from 'pouchdb-browser';

// Local and remote DBs
const localDB = new PouchDB('mydb');
const remoteDB = new PouchDB('http://localhost:5984/mydb');

// Basic two-way live sync with retry
const sync = localDB.sync(remoteDB, {
  live: true,
  retry: true
})
.on('change', info => {
  console.log('Sync change', info);
})
.on('paused', err => {
  // replication paused (e.g., offline or up to date)
  console.log('Sync paused', err);
})
.on('active', () => {
  // resumed
  console.log('Sync active again');
})
.on('error', err => {
  console.error('Unhandled sync error', err);
});
```

### Pull-Only or Push-Only

**Pull-only** (client receives updates, doesn't send):

```javascript
localDB.sync(remoteDB, {
  pull: { live: true, retry: true },
  push: false
});
```

**Push-only** (client sends local changes to server, but doesn't fetch):

```javascript
localDB.sync(remoteDB, {
  pull: false,
  push: { live: true, retry: true }
});
```

### Initial One-off Replication + Continuous Sync

A common pattern to reduce initial load:

1. Do a one-time pull from the server to local
2. After that completes, start a two-way live sync

```javascript
localDB.replicate.from(remoteDB)
  .on('complete', info => {
    // Now start continuous sync
    localDB.sync(remoteDB, { live: true, retry: true })
      .on('change', /* … */)
      .on('error', /* … */);
  })
  .on('error', err => { 
    console.error('Initial replication failed', err); 
  });
```

## Summary of Best Practices

1. ✅ Use `live: true` + `retry: true` for apps that go offline/online
2. ✅ Use event listeners (`paused`, `active`, `change`) to respond to state changes
3. ✅ If you only need one direction, explicitly configure `pull` or `push`
4. ✅ For large or specific datasets, use filters or sync sub-sets (doc IDs, query params)
5. ✅ Ensure your remote CouchDB (or compatible server) is correctly set up for CORS and security

## Common Pitfalls

### ❌ Using `live: false` without proper completion handling

This causes PouchDB to keep polling even after sync is complete, leading to infinite loops.

**Wrong:**
```javascript
localDB.sync(remoteDB, {
  live: false,  // Will cause infinite polling!
  retry: false
});
```

**Right:**
```javascript
// Either use live sync:
localDB.sync(remoteDB, {
  live: true,
  retry: true
});

// OR use one-shot replication:
localDB.replicate.from(remoteDB)
  .on('complete', () => console.log('Done!'));
```

### ❌ Not handling the `paused` event

When sync pauses (e.g., up to date or offline), you should update your UI accordingly.

**Better:**
```javascript
.on('paused', err => {
  if (err) {
    // Network error - will retry
    this.syncStatus = 'error';
  } else {
    // Up to date
    this.syncStatus = 'synced';
  }
});
```
