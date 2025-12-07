# Couch-Sitter Architecture & Design

This document outlines the architecture, design decisions, and data relationships in Couch-Sitter.

## System Overview

Couch-Sitter is a single-page admin application for managing multi-application, multi-tenant CouchDB environments. **All users and tenants** are stored centrally in the `couch-sitter` database, while application databases (roady, booking, etc.) contain only business data with `tenant_id` references.

```
┌───────────────────────────────────────────────────────────────┐
│   Couch-Sitter (Browser Admin UI)                             │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ Alpine.js UI (app.js)                                    │ │
│  ├──────────────────────────────────────────────────────────┤ │
│  │ PouchDB Database Layer (db.js)                           │ │
│  ├──────────────────────────────────────────────────────────┤ │
│  │ IndexedDB (Local Storage)                                 │ │
│  └──────────────────────────────────────────────────────────┘ │
│              ↕ (Sync to central registry)                      │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ CouchDB Server (/couch-sitter) - Central Registry        │ │
│  │ • All Users, Tenants, Applications                        │ │
│  └──────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────┘

┌───────────────────────────────────────────────────────────────┐
│   Application Databases (Roady, Booking, etc.)                │
│  ┌──────────────────┐  ┌──────────────────┐  ┌─────────────┐ │
│  │ roady Database   │  │ booking Database │  │ other DBs...│ │
│  ├──────────────────┤  ├──────────────────┤  ├─────────────┤ │
│  │ Business Data:   │  │ Business Data:   │  │ ...         │ │
│  │ • Gigs           │  │ • Reservations   │  │             │ │
│  │ • Equipment      │  │ • Venues         │  │             │ │
│  │ (tenant_id refs) │  │ (tenant_id refs) │  │             │ │
│  └──────────────────┘  └──────────────────┘  └─────────────┘ │
│              ↑────────────────────────────────────────────────│
│              References to tenants in couch-sitter DB          │
└───────────────────────────────────────────────────────────────┘
```

## Data Model

### Entity Relationships

```
┌─────────────────┐
│  Application    │
└────────┬────────┘
         │ (1-to-Many)
         ├──→ Tenant (Regular)
         │    ├──→ Users (through user.tenantIds)
         │    └──→ deletedAt field for soft delete
         │
         └──→ Database Name Mapping
              (roady, booking, inventory, etc.)

┌──────────┐
│  User    │ (Global)
├──────────┤
│  email   │ (Unique, immutable after creation)
│  name    │
│  personal│──→ Personal Tenant (1-to-1, auto-created)
│ Tenant   │
│ tenantId │
│  ↓       │
│ tenant   │
│  Ids     │──→ Many Tenants (can be regular or personal)
└──────────┘

┌──────────────┐
│  Tenant      │
├──────────────┤
│  Regular:    │
│  - name      │
│  - appId     │ (Immutable after creation)
│  - description
│              │
│  Personal:   │
│  - userId    │ (Reference to owner)
│  - appId     │ (Tied to database user logged into)
│  - isPersonal│ = true
└──────────────┘
```

### Document Types & Schemas

#### Document ID Patterns

All documents use timestamps in IDs to ensure uniqueness:
- Applications: `app_<timestamp>`
- Tenants: `tenant_<timestamp>`
- Users: `user_<timestamp>`

#### Application Document

```javascript
{
  _id: 'app_1699000000000',
  type: 'application',
  name: 'Roady',
  description: 'Band management application',
  databaseName: 'roady',
  clerkIssuerId: 'https://roady.clerk.accounts.dev',
  createdAt: '2024-11-07T12:00:00Z',
  updatedAt: '2024-11-07T12:30:00Z',
  deletedAt: null  // Set when soft-deleted
}
```

#### Tenant Documents (Regular)

```javascript
{
  _id: 'tenant_1699000001000',
  type: 'tenant',
  name: 'Main Venue Group',
  description: 'Our primary equipment tenants',
  applicationId: 'app_1699000000000',  // Foreign key to Application
  isPersonal: false,
  createdAt: '2024-11-07T12:05:00Z',
  updatedAt: '2024-11-07T12:35:00Z',
  deletedAt: null
}
```

#### Tenant Documents (Personal)

Personal tenants are auto-created by the JWT proxy when a user first authenticates to an application. Each user gets one personal tenant per application they use.

```javascript
{
  _id: 'tenant_1699000002000',
  type: 'tenant',
  name: 'John Doe (Personal)',
  description: 'Personal tenant',
  applicationId: 'roady',  // Tied to the database/app they logged into
  isPersonal: true,
  userId: 'user_1699000000500',  // Back-reference to owner
  createdAt: '2024-11-07T12:10:00Z',
  deletedAt: null
}
```

**Note:** Personal tenants created by the proxy have `applicationId` set to the database name (e.g., "roady", "booking", "couch-sitter"). This allows users to have separate personal workspaces for each application they use.

#### User Document

```javascript
{
  _id: 'user_1699000000500',
  type: 'user',
  email: 'john@example.com',
  name: 'John Doe',
  personalTenantId: 'tenant_1699000002000',  // Reference to personal tenant
  tenantIds: [
    'tenant_1699000002000',  // Personal tenant
    'tenant_1699000001000',  // Regular tenant they belong to
    'tenant_1699000003000'   // Another tenant
  ],
  createdAt: '2024-11-07T12:10:00Z',
  updatedAt: '2024-11-07T12:40:00Z',
  deletedAt: null
}
```

## Key Design Decisions

### 1. Local-First with Optional Sync

**Decision:** Store all data locally in IndexedDB first, optionally sync to CouchDB server.

**Rationale:**
- Couch-Sitter works completely offline
- Users don't need server connection for basic functionality
- Optional sync enables multi-device workflow
- Avoids network latency for common operations

**Implementation:**
- PouchDB handles local IndexedDB storage
- PouchDB `sync()` handles bidirectional replication
- Sync is configurable in Settings > Options

### 2. Soft Deletes

**Decision:** Mark documents as deleted instead of removing them.

**Rationale:**
- Users can recover deleted data from Trash
- Maintains referential integrity
- Easier to implement than cascading deletes
- Audit trail of deletions via `deletedAt` timestamp

**Implementation:**
- Add `deletedAt` field (ISO string) when deleting
- Filter out documents with `deletedAt` in queries
- Trash section shows documents where `deletedAt` is set

### 3. Auto-Create Personal Tenant

**Decision:** Every user automatically gets one personal tenant.

**Rationale:**
- Users always have a private space
- Simplifies user creation (no extra step needed)
- Maintains 1-to-1 user-to-personal-tenant relationship
- Personal tenant can't be modified or removed separately

**Implementation:**
- `DB.addUser()` creates both user and personal tenant in atomic operation
- Store `personalTenantId` in user document
- `DB.deleteUser()` also soft-deletes personal tenant
- `DB.restoreUser()` also restores personal tenant

### 4. Immutable Foreign Keys

**Decision:** Once a tenant is created for an app, the app reference can't be changed.

**Rationale:**
- Prevents data inconsistency
- Simpler application logic
- Matches real-world constraint (tenant belongs to one app)

**Implementation:**
- `DB.updateTenant()` doesn't allow changing `applicationId`
- UI doesn't provide field to change application
- `applicationId` shown in read-only disabled input

### 5. User-Tenant Many-to-Many via Array

**Decision:** Store `tenantIds` array in user document instead of separate join table.

**Rationale:**
- Simpler schema for small-to-medium deployments
- Reduces queries needed
- Consistent with document-oriented paradigm
- Avoids complexity of separate join collection

**Tradeoffs:**
- Array size grows with number of tenants
- No direct "get all users in tenant" query (requires scanning all users)
- Future enhancement: add reverse index if needed

### 6. Global Users, App-Scoped Tenants

**Decision:** Users are global across all apps, but each user gets a personal tenant scoped to each application they use.

**Rationale:**
- User might work across multiple applications (Roady, Booking, etc.)
- Each personal tenant is scoped to a specific application
- Reflects real-world scenario: same person works in multiple contexts
- Allows users to create additional shared tenants within each app
- Personal tenant for "roady" is separate from personal tenant for "booking"

**Implementation:**
- Personal tenants have `applicationId` set to the database name they belong to
- `DB.getAllUsers()` returns all users across all applications
- `DB.getUsersByApplication(appId)` filters users by their tenant memberships
- User.tenantIds contains personal tenants (one per app) and shared tenants they've joined

### 7. Timestamp-Based IDs

**Decision:** Use `<type>_<timestamp>` format for document IDs.

**Rationale:**
- Globally unique without server
- Chronologically sortable
- No conflicts in distributed scenarios
- Human-readable in logs/debugging

**Format:**
- `app_1699000000000` (type + milliseconds since epoch)
- `tenant_1699000001000`
- `user_1699000000500`

## Data Flow

### Adding a User

```
1. User enters email + name in dialog
2. Click "Save"
3. app.js calls DB.addUser(userData)
4. db.js:
   a. Generate personalTenantId
   b. Create personal tenant document
   c. Create user document with:
      - personalTenantId reference
      - tenantIds = [personalTenantId]
   d. Save both documents to IndexedDB
   e. Return result
5. app.js reloads users list
6. UI updates with new user
7. If sync enabled, syncs to CouchDB server
```

### Querying Users by Application

```
1. app.js calls DB.getUsersByApplication(appId)
2. db.js:
   a. Query all tenants where applicationId === appId
   b. Collect their _ids
   c. Query all users
   d. Filter users where any tenantId matches app's tenants
   e. Return filtered list
3. app.js displays in table
```

### Deleting a User

```
1. User clicks delete in table
2. Confirmation dialog
3. app.js calls DB.deleteUser(userId)
4. db.js:
   a. Fetch user document
   b. Set deletedAt = now
   c. Save user
   d. Fetch personal tenant
   e. Set deletedAt = now on tenant
   f. Save tenant
5. app.js:
   a. Reloads users
   b. Shows snackbar with "Undo" option
6. If user clicks "Undo":
   a. app.js calls DB.restoreUser(userId)
   b. db.js clears deletedAt on both user and personal tenant
```

## Concurrency & Conflicts

### PouchDB Conflict Resolution

When syncing with CouchDB, document conflicts can occur if same document is edited on multiple devices:

```javascript
// Both devices modified document user_123 locally
// CouchDB sync detects conflict
// PouchDB handles automatically:
// - Creates revision tree
// - Marks one as "winning" revision
// - Other stored as conflicting revision
// - App code can query/resolve manually if needed
```

**Current Approach:** Accept CouchDB's deterministic conflict resolution (based on revision ID). For admin app, conflicts are unlikely (sequential edits to same doc).

### Update Conflicts (409 Errors)

When updating, we fetch latest revision first:

```javascript
async updateTenant(tenant) {
  const latest = await this.db.get(tenant._id);
  tenant._rev = latest._rev;  // Use latest revision
  await this.db.put(tenant);   // Update with current revision
}
```

This prevents 409 "Conflict" errors from CouchDB.

## UI Architecture

### Alpine.js State Management

```
window.Alpine.data('couch_sitter', () => ({
  // State (reactive properties)
  currentView: 'apps',
  applications: [],
  users: [],

  // Methods
  async loadApplications() { ... },
  async saveUser() { ... },

  // Form state
  newUser: { email: '', name: '' },
  editingUser: null,

  // UI state
  showAddUser: false,

  // etc.
}))
```

**Reactivity:** Alpine.js reactivity triggers whenever:
- State properties change
- Computed properties are accessed
- Event handlers update state

### Navigation Flow

```
Default: Apps View
   ↓
   ├── Apps: List/Add/Edit/Delete applications
   ├── Tenants: Select app → List/Add/Edit/Delete tenants
   ├── Users: Filter by app → List/Add/Edit/Delete users
   └── Settings:
       ├── Options: Sync configuration
       └── Trash: Restore deleted items
```

## Performance Considerations

### Query Efficiency

1. **getAllUsers()** - Scans all users (filtered in-memory)
   - Acceptable for < 10,000 users
   - Future: Add CouchDB MapReduce views

2. **getUsersByApplication(appId)** - Nested loop
   - Gets all app tenants (first query)
   - Filters users by tenant membership (second query + filtering)
   - Acceptable for typical tenant counts

3. **Soft delete filtering** - Done in-memory
   - All queries filter `!doc.deletedAt`
   - No database-level filtering
   - OK because admin app has modest data volume

### Optimization Opportunities

- **CouchDB Views** for filtering by application
- **Mango Queries** instead of allDocs + filter
- **Pagination** for large user/tenant lists
- **Search indexes** for name/email search

## Security Considerations

### Authentication

- **Couch-Sitter itself has NO authentication**
- Should be secured by reverse proxy (Nginx with auth)
- Assumes admin access means you can see all data

### CouchDB Access

- Optional sync credentials stored in Settings
- Credentials embedded in URL (not secure for production)
- Should use proper CouchDB authentication layer

### Data Validation

- Email format validated in HTML input type
- Name/app name required fields
- No server-side validation (all in-browser)
- Suitable only for trusted admin users

## Testing Strategy

### Manual Testing Checklist

- [ ] Add application → appears in list
- [ ] Edit application → changes save
- [ ] Delete application → appears in trash
- [ ] Restore application → reappears in list
- [ ] Add tenant → requires app selection
- [ ] Tenant app cannot be changed
- [ ] Delete tenant → undo works
- [ ] Add user → personal tenant auto-created
- [ ] User email cannot be changed after creation
- [ ] Delete user → personal tenant also deleted
- [ ] Restore user → personal tenant also restored
- [ ] Filter users by app works
- [ ] Sync to CouchDB works
- [ ] Soft-deleted items don't appear in main views
- [ ] Deleted items appear in trash

### Automated Testing

Currently: No automated tests. Candidates for future:
- Vitest for db.js unit tests
- PlayWright for UI e2e tests
- CouchDB mock for sync testing

## Future Enhancements

### Short Term
- [ ] Search/filter users and tenants
- [ ] Bulk operations (import users CSV, export data)
- [ ] User roles within tenants
- [ ] Audit logging

### Medium Term
- [ ] User-tenant permission matrix
- [ ] Tenant resource quotas
- [ ] Better sync status UI
- [ ] Offline indicator

### Long Term
- [ ] Multi-app aggregated dashboard
- [ ] User activity reports
- [ ] CouchDB replication status
- [ ] API for programmatic management

## References

### Related Documentation

- [README.md](README.md) - User guide and feature overview
- CouchDB Documentation: https://docs.couchdb.org/
- PouchDB Documentation: https://pouchdb.com/
- Alpine.js Documentation: https://alpinejs.dev/

### Key Files

- `index.html` - HTML markup and templates (500+ lines)
- `js/app.js` - Alpine.js application logic (480+ lines)
- `js/db.js` - PouchDB database layer (740+ lines)

### Architecture Diagram Files

All diagrams in this document can be recreated using Mermaid, PlantUML, or similar tools.
