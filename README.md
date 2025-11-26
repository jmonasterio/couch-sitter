# Couch-Sitter

**Admin Dashboard for CouchDB Multi-Tenant Applications**

Couch-Sitter is a web-based admin panel for managing multi-application, multi-tenant CouchDB environments. It allows administrators to manage applications, their associated tenants, and users with automatic personal tenant creation.

## Features

### Applications
- Create, edit, and delete CouchDB applications
- Each application maps to a specific CouchDB database
- Associate applications with Clerk JWT issuers for authentication
- Optional descriptions and custom database names
- Soft delete with restore from trash

### Tenants
- Multi-tenant organization management per application
- Filter tenants by application
- Create, edit, and delete tenants
- Soft delete with restore capability
- Each tenant is associated with exactly one application (immutable)

### Users
- Global user management across all applications
- Automatic personal tenant creation for each user
- Users can belong to multiple tenants across different applications
- Filter users by application
- Edit user email and name
- Delete users (also deletes their personal tenant)
- Restore deleted users from trash

### Data Management
- Local-first architecture with PouchDB
- Optional sync to remote CouchDB server
- Bidirectional continuous sync
- All data stored locally in browser IndexedDB by default
- Soft delete pattern for all entities

## Architecture

### Data Model

```
Application (1) ──→ (Many) Tenant
    ↓
  database names: 'roady', 'booking', etc.

User (1) ──→ (1) Personal Tenant
User (Many) ──→ (Many) Tenants (through user.tenantIds)

Tenant (1) ──→ (Many) Users (stored as user.tenantIds)
```

### Document Types

**Application**
```javascript
{
  _id: 'app_<timestamp>',
  type: 'application',
  name: 'Roady',
  description: 'Band management app',
  databaseName: 'roady',
  clerkIssuerId: 'https://roady.clerk.accounts.dev',
  createdAt: ISO string,
  updatedAt: ISO string,
  deletedAt: ISO string (if deleted)
}
```

**Tenant (Regular)**
```javascript
{
  _id: 'tenant_<timestamp>',
  type: 'tenant',
  name: 'Organization Name',
  description: 'Description',
  applicationId: 'app_<timestamp>',
  isPersonal: false,
  createdAt: ISO string,
  updatedAt: ISO string,
  deletedAt: ISO string (if deleted)
}
```

**Tenant (Personal)**
```javascript
{
  _id: 'tenant_<timestamp>',
  type: 'tenant',
  name: 'User Name (Personal)',
  description: 'Personal tenant',
  applicationId: null,
  isPersonal: true,
  userId: 'user_<timestamp>',
  createdAt: ISO string,
  deletedAt: ISO string (if deleted)
}
```

**User**
```javascript
{
  _id: 'user_<timestamp>',
  type: 'user',
  email: 'user@example.com',
  name: 'User Name',
  personalTenantId: 'tenant_<timestamp>',
  tenantIds: ['tenant_<timestamp>', ...],  // All tenants user is in (includes personal)
  createdAt: ISO string,
  updatedAt: ISO string,
  deletedAt: ISO string (if deleted)
}
```

## Usage

### Setup

1. Open `index.html` in a web browser
2. Couch-Sitter uses browser local storage (IndexedDB) for data
3. Optional: Configure CouchDB sync in Settings > Options

### Managing Applications

1. Go to **Apps** tab
2. Click **+ Add Application**
3. Enter:
   - Application Name (required)
   - Description (optional)
   - Database Name (auto-generated if empty)
   - Clerk Issuer URL (optional)
4. Click **Save**

### Managing Tenants

1. Go to **Tenants** tab
2. Click on an application card to select it
3. Click **+ Add Tenant** to create a new tenant
4. Enter:
   - Tenant Name (required)
   - Description (optional)
5. Click **Save**
6. Edit tenants by clicking the **Edit** button in the table
7. Delete tenants by clicking delete in the edit dialog

### Managing Users

1. Go to **Users** tab
2. Optional: Filter by application using the dropdown
3. Click **+ Add User** to create a new user
4. Enter:
   - Email (required, cannot be changed after creation)
   - Name (required)
5. Click **Save** - personal tenant is created automatically
6. Edit users by clicking the **Edit** button in the table
7. Delete users by clicking delete in the edit dialog
8. Restore users from Settings > Trash

### Syncing with CouchDB

1. Go to **Settings** > **Options**
2. Enter your CouchDB Server URL:
   ```
   https://username:password@your-couchdb-server.com
   ```
3. Click Save
4. Sync will start automatically and run continuously
5. View Sync Status to verify connection
6. Click **Disconnect** to stop syncing

## Data Persistence

### Local Storage (Default)
- All data stored in browser's IndexedDB
- Data persists between sessions
- Completely local - no server required

### Server Sync (Optional)
- Enable in Settings > Options
- Syncs to `/couch-sitter` database on your CouchDB server
- Bidirectional: changes on any device sync automatically
- Configure with server credentials in URL

## Soft Deletes & Trash

All deletions are "soft deletes" - items are marked as deleted but not removed:
- Deleted items appear in Settings > Trash
- Users can restore items from trash
- Undo notifications appear after deletion with 4-second timeout
- Restoring deleted users also restores their personal tenant

## Development

### Technology Stack
- Alpine.js for UI components
- PouchDB for local database
- Pico CSS for styling
- Vanilla JavaScript

### File Structure
```
couch-sitter/
├── index.html          # Main HTML with all views
├── js/
│   ├── app.js         # Alpine.js application logic
│   └── db.js          # PouchDB database layer
├── css/
│   └── style.css      # Custom styles (if any)
└── README.md          # This file
```

### Building/Running Locally
```bash
# Simply open index.html in a web browser
# Or serve via HTTP server:
python -m http.server 8000
# Then navigate to http://localhost:8000
```

## API Reference

### Applications (db.js)
- `DB.getAllApplications()` - Get all active applications
- `DB.getApplication(id)` - Get single application
- `DB.addApplication(app)` - Create application
- `DB.updateApplication(app)` - Update application
- `DB.deleteApplication(id)` - Soft delete application
- `DB.restoreApplication(id)` - Restore from trash
- `DB.getDeletedApplications()` - Get deleted applications

### Tenants (db.js)
- `DB.getAllTenants()` - Get all active tenants
- `DB.getTenantsByApplication(appId)` - Get tenants for app
- `DB.getTenant(id)` - Get single tenant
- `DB.addTenant(tenant, appId)` - Create tenant for app
- `DB.updateTenant(tenant)` - Update tenant
- `DB.deleteTenant(id)` - Soft delete tenant
- `DB.restoreTenant(id)` - Restore from trash
- `DB.getDeletedTenants()` - Get deleted tenants

### Users (db.js)
- `DB.getAllUsers()` - Get all active users
- `DB.getUsersByApplication(appId)` - Get users in app's tenants
- `DB.getUser(id)` - Get single user
- `DB.addUser(user)` - Create user + personal tenant
- `DB.updateUser(user)` - Update user
- `DB.deleteUser(id)` - Soft delete user + personal tenant
- `DB.restoreUser(id)` - Restore user + personal tenant
- `DB.getDeletedUsers()` - Get deleted users
- `DB.addUserToTenant(userId, tenantId)` - Add user to tenant
- `DB.removeUserFromTenant(userId, tenantId)` - Remove user from tenant
- `DB.getTenantsForUser(userId)` - Get all user's tenants

## Known Limitations

1. No authentication/authorization in Couch-Sitter itself (should be secured by reverse proxy)
2. No user role assignment to tenants (all users have same permissions in all their tenants)
3. No bulk operations
4. Personal tenant cannot be reassigned or deleted separately from user
5. Users cannot be added to their personal tenant - they're already members by default

## Future Enhancements

- User roles within tenants (admin, member, viewer)
- Bulk user/tenant operations
- Search and advanced filtering
- Audit logging
- User/tenant metadata
- Tenant quotas
- Per-application user permissions

## Related Projects

- **MyCouch JWT Proxy** - Authentication gateway for CouchDB (one per application)
- **Roady PWA** - Band management app using Couch-Sitter admin panel
- **CouchDB** - Document database backend
- **Clerk** - Authentication provider (optional)

## License

This project is part of the MyCouch ecosystem.
