// Alpine.js main application
document.addEventListener('alpine:init', () => {
    Alpine.data('couch_sitter', () => ({
        // State
        currentView: 'apps',
        applications: [],
        deletedApplications: [],
        storageUsage: {},    // db_id -> { image_files, image_bytes, doc_count, doc_bytes }
        _storageLoaded: false, // GET /api/usage once per session (full D1 scan; not per-sync)
        tenants: [],
        deletedTenants: [],
        tenantMap: new Map(), // O(1) lookup by tenantId
        users: [],
        deletedUsers: [],
        nostrAccounts: [],
        selectedApplicationId: null,

        // UI state
        showAddApplication: false,
        editingApplication: null,
        showAddTenant: false,
        editingTenant: null,
        showAddUser: false,
        editingUser: null,
        isLoading: true,

        // Options
        options: {
            couchDbUrl: ''
        },
        syncError: null,
        syncStatus: 'idle',

        // Form data
        newApplication: {
            name: '',
            description: '',
            databaseName: '',
        },
        newTenant: {
            name: '',
            description: ''
        },
        newUser: {
            email: '',
            name: ''
        },
        tenantApplicationFilter: null,

        // Confirmation dialogs
        confirmationDialog: {
            isOpen: false,
            title: '',
            message: '',
            confirmText: 'Confirm',
            cancelText: 'Cancel',
            action: null,
            isDangerous: false
        },

        // Snackbar (undo notification)
        snackbar: {
            isOpen: false,
            message: '',
            action: null,
            timeout: null
        },

        // Audit logs
        auditLogs: [],
        auditLogsLoading: false,
        auditLogsError: null,
        auditLogsFilters: {
            action: '',
            status: '',
            user_id: ''
        },
        auditLogsPagination: {
            skip: 0,
            limit: 50,
            total: 0
        },

        // Initialize
         async init() {
            // Event wiring FIRST — synchronously, before any await. The boot
            // flow (index.html) dispatches `nostr-connected` after restoring a
            // session; if registration waited until after the loads below, a
            // fast restore would fire the event before we listen and the UI
            // would keep the empty pre-auth lists (fallback-DB reads).

            // Identity bound + scoped DB active → re-read everything. The
            // initial loads below run pre-auth against the transient fallback
            // DB and legitimately see zero docs.
            window.addEventListener('nostr-connected', async () => {
                await this.reloadAdminLists();
            });

             // Reload admin lists when sync applies remote changes. The
             // sync layer dispatches `db-sync-change` with { catchup|polled,
             // count } for batch pulls or { seq, doc_id } for a single live
             // change — reload only when something actually arrived.
            window.addEventListener('db-sync-change', async (e) => {
                const d = e.detail || {};
                const hasChanges = (typeof d.count === 'number' && d.count > 0) || !!d.doc_id;
                if (!hasChanges) return;
                await this.reloadAdminLists();
            });

            // Listen for sync status changes
            window.addEventListener('db-sync-change', () => {
                this.syncStatus = 'active';
            });

            window.addEventListener('db-sync-paused', (e) => {
                this.syncStatus = e.detail?.error ? 'error' : 'paused';
            });

            window.addEventListener('db-sync-error', (e) => {
                console.log('[App] Sync error event:', e.detail);
                this.syncStatus = 'error';
            });

            window.addEventListener('db-sync-active', () => {
                console.log('[App] Sync active event');
                this.syncStatus = 'active';
            });

            window.addEventListener('db-sync-complete', (e) => {
                console.log('[App] Sync complete event:', e.detail);
                this.syncStatus = 'idle'; // Complete usually means stopped, so idle
            });
            // Initial loads. Pre-auth these read the fallback DB (empty);
            // the `nostr-connected` handler above re-reads once the scoped
            // DB is bound.
            await this.loadOptions();
            await this.loadApplications();
            await this.loadStorageUsage();
            await this.loadAllTenants();
            await this.loadUsers();
            await this.loadDeletedTenants();
            this.refreshNostrSession();
            this.isLoading = false;

            // Setup sync if URL is configured
            if (this.options.couchDbUrl) {
                await this.enableSync();
            }

            // Watch for view changes to load audit logs when needed
            this.$watch('currentView', (view) => {
                if (view === 'audit-logs') {
                    this.loadAuditLogs(0);
                }
            });

            // Watch for filter changes to reload logs
            this.$watch('auditLogsFilters', () => {
                if (this.currentView === 'audit-logs') {
                    this.loadAuditLogs(0);
                }
            }, { deep: true });
        },
        // One-stop refresh of every admin list. Called when the authed
        // identity binds (nostr-connected) and when sync lands new docs.
        async reloadAdminLists() {
            await this.loadApplications();
            await this.loadStorageUsage();
            await this.loadAllTenants();
            await this.loadUsers();
            await this.loadDeletedTenants();
            await this.loadDeletedUsers();
        },

        async loadDeletedTenants() {
            try {
                this.deletedTenants = await DB.getDeletedTenants();
            } catch (err) {
                console.error('Failed to load deleted tenants:', err);
                this.deletedTenants = [];
            }
        },

        async loadOptions() {
            try {
                const saved = await DB.getOptions();
                if (saved && Object.keys(saved).length > 0) {
                    this.options = saved;
                }

                // Default sync URL if missing
                if (this.options.couchDbUrl === 'http://localhost:5985' || this.options.couchDbUrl === 'http://argw.com:5985' || this.options.couchDbUrl === 'https://db.argw.com') {
                    console.log('🔧 Migrating legacy default CouchDB URL → same-origin /__api__');
                    this.options.couchDbUrl = '';
                    await this.saveOptions();
                }
            } catch (e) {
                console.error('Failed to load options:', e);
            }
        },

        // Application operations
        async loadApplications() {
            try {
                this.applications = await DB.getAllApplications();
                this.deletedApplications = await DB.getDeletedApplications();
            } catch (err) {
                console.error('Failed to load applications:', err);
                this.applications = [];
                this.deletedApplications = [];
            }
        },

        // Storage rolled up per app (db_id) from GET /api/usage: image (R2)
        // bytes + document (D1 body) bytes. Loaded ONCE per session — it's a
        // full D1 scan, so it is NOT re-run on every sync; the ↻ button forces
        // a re-pull. Best-effort: failure/pre-auth 401 leaves it blank and
        // never blocks the admin lists.
        async loadStorageUsage(force = false) {
            try {
                if (!(window.Auth && window.Auth.isAuthenticated && window.Auth.isAuthenticated())) return;
                if (this._storageLoaded && !force) return;
                const base = (this.options.couchDbUrl || (location.origin + '/__api__')).replace(/\/+$/, '');
                const response = await window.Auth.fetchWithAuth(`${base}/api/usage`, { method: 'GET' });
                if (!response.ok) return;
                const data = await response.json();
                const map = {};
                for (const u of (data.usage || [])) {
                    map[u.db_id] = {
                        image_files: u.image_files || 0,
                        image_bytes: u.image_bytes || 0,
                        doc_count: u.doc_count || 0,
                        doc_bytes: u.doc_bytes || 0,
                    };
                }
                this.storageUsage = map;
                this._storageLoaded = true;
            } catch (err) {
                console.warn('Failed to load storage usage:', err);
            }
        },

        refreshStorageUsage() { return this.loadStorageUsage(true); },

        // Per-app display strings — matched by the app's db name.
        appImages(app) {
            const u = this.storageUsage[app.database_name];
            if (!u || !u.image_files) return '—';
            return `${u.image_files} img · ${this.formatBytes(u.image_bytes)}`;
        },

        appDocs(app) {
            const u = this.storageUsage[app.database_name];
            if (!u || !u.doc_count) return '—';
            return `${u.doc_count} docs · ${this.formatBytes(u.doc_bytes)}`;
        },

        formatBytes(n) {
            if (!n) return '0 B';
            const units = ['B', 'KB', 'MB', 'GB'];
            const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
            return `${(n / Math.pow(1024, i)).toFixed(i ? 1 : 0)} ${units[i]}`;
        },

        resetNewApplication() {
            this.newApplication = {
                name: '',
                description: '',
                databaseName: '',
            };
        },

        openCreateApplicationDialog() {
            this.editingApplication = null;
            this.resetNewApplication();
            this.showAddApplication = true;
        },

        editApplication(app) {
            this.editingApplication = app;
            this.newApplication = {
                name: app.name,
                description: app.description || '',
                databaseName: app.database_name || '',
            };
            this.showAddApplication = true;
        },

        cancelApplicationEdit() {
            this.showAddApplication = false;
            this.editingApplication = null;
            this.resetNewApplication();
        },

        async saveApplication() {
            if (!this.newApplication.name.trim()) {
                alert('Application name is required');
                return;
            }

            if (!this.newApplication.databaseName.trim()) {
                this.newApplication.databaseName = this.newApplication.name
                    .toLowerCase()
                    .replace(/\s+/g, '_')
                    .replace(/[^a-z0-9_]/g, '');
            }

            try {
                if (this.editingApplication) {
                    // Update existing
                    await DB.updateApplication({
                        ...this.editingApplication,
                        name: this.newApplication.name,
                        description: this.newApplication.description,
                        databaseName: this.newApplication.databaseName,
                    });
                } else {
                    // Create new
                    await DB.addApplication(this.newApplication);
                }

                await this.loadApplications();
                this.cancelApplicationEdit();
            } catch (err) {
                console.error('Error saving application:', err);
                alert('Failed to save application: ' + err.message);
            }
        },

        async deleteApplication(id) {
            const app = this.applications.find(a => a._id === id);
            if (!app) return;

            const confirmed = await this.showConfirmation(
                'Delete Application',
                `Delete "${app.name}"? You can restore it from trash.`,
                'Delete',
                true
            );

            if (confirmed) {
                try {
                    await DB.deleteApplication(id);
                    const appName = app.name;
                    await this.loadApplications();
                    this.cancelApplicationEdit(); // Close the edit dialog

                    this.showSnackbar(
                        `Deleted application "${appName}"`,
                        async () => {
                            await DB.restoreApplication(id);
                            await this.loadApplications();
                        }
                    );
                } catch (err) {
                    console.error('Error deleting application:', err);
                    alert('Failed to delete application: ' + err.message);
                }
            }
        },

        async restoreApplication(id) {
            try {
                await DB.restoreApplication(id);
                await this.loadApplications();
                this.showSnackbar('Application restored');
            } catch (err) {
                console.error('Error restoring application:', err);
                alert('Failed to restore application: ' + err.message);
            }
        },

        resetNewApplication() {
            this.newApplication = {
                name: '',
                description: '',
                databaseName: '',
            };
        },

        // Tenant operations
        async loadTenants() {
            try {
                const all = await DB.getAllTenants();
                if (this.tenantApplicationFilter) {
                    const app = this.applications.find(a => a._id === this.tenantApplicationFilter) || null;
                    const refs = new Set([this.tenantApplicationFilter, app?.name, app?.database_name].filter(Boolean));
                    this.tenants = all.filter(t => refs.has(t.application_id));
                } else {
                    this.tenants = all;
                }

                // Build lookup map for O(1) tenant name lookups
                this.tenantMap.clear();
                this.tenants.forEach(tenant => {
                    if (tenant._id) {
                        this.tenantMap.set(tenant._id, tenant.name);
                    }
                });
            } catch (err) {
                console.error('Failed to load tenants:', err);
                this.tenants = [];
                this.tenantMap.clear();
            }
            // Always reload all deleted tenants (needed for trash section)
            await this.loadDeletedTenants();
        },

        async loadAllTenants() {
            try {
                this.tenants = await DB.getAllTenants();
                console.log('Loaded all tenants:', this.tenants.length);
                console.log('Tenant list:', this.tenants.map(t => ({ id: t._id, name: t.name, deleted: !!t.deleted_at })));

                // Build lookup map for O(1) tenant name lookups
                this.tenantMap.clear();
                this.tenants.forEach(tenant => {
                    if (tenant._id) {
                        this.tenantMap.set(tenant._id, tenant.name);
                    }
                });
            } catch (err) {
                console.error('Failed to load tenants:', err);
                this.tenants = [];
                this.tenantMap.clear();
            }
        },

        filterTenantsByApplication(appId) {
            console.log('filterTenantsByApplication called with:', appId);
            this.tenantApplicationFilter = appId;
            console.log('tenantApplicationFilter set to:', this.tenantApplicationFilter);
            this.loadTenants();
        },

        async selectTenant(id) {
            this.selectedTenantId = id;
            if (id) {
                this.selectedTenant = this.tenants.find(t => t._id === id);
                this.showTenantModal = true;
            }
        },

        async saveTenant() {
            if (!this.newTenant.name.trim()) {
                alert('Tenant name is required');
                return;
            }

            try {
                if (this.editingTenant) {
                    // Update existing tenant
                    await DB.updateTenant({
                        ...this.editingTenant,
                        name: this.newTenant.name,
                        description: this.newTenant.description
                    });
                    this.showSnackbar('Tenant updated successfully', 'success');
                } else {
                    // Add new tenant
                    await DB.addTenant(this.newTenant, this.tenantApplicationFilter);
                    this.showSnackbar('Tenant created successfully', 'success');
                }

                await this.loadTenants();
                this.cancelTenantEdit();
            } catch (err) {
                console.error('Error saving tenant:', err);
                alert('Failed to save tenant: ' + err.message);
            }
        },

        openCreateTenantDialog() {
            this.editingTenant = null;
            this.resetNewTenant();
            this.showAddTenant = true;
        },

        editTenant(tenant) {
            this.editingTenant = tenant;
            this.newTenant = {
                name: tenant.name,
                description: tenant.description || ''
            };
            this.showAddTenant = true;
        },

        cancelTenantEdit() {
            this.showAddTenant = false;
            this.editingTenant = null;
            this.resetNewTenant();
        },


        async deleteTenant(id) {
            if (id === 'tenant_couch_sitter_admins') {
                alert('Cannot delete the Admin Tenant. This is a protected system resource.');
                return;
            }

            const tenant = this.tenants.find(t => t._id === id);
            if (!tenant) return;

            const confirmed = await this.showConfirmation(
                'Delete Tenant',
                `Delete "${tenant.name}"? You can restore it from trash.`,
                'Delete',
                true
            );

            if (confirmed) {
                try {
                    await DB.deleteTenant(id);
                    const tenantName = tenant.name;

                    if (this.selectedApplicationId) {
                        await this.loadTenants();
                    } else {
                        await this.loadAllTenants();
                    }

                    this.cancelTenantEdit();

                    this.showSnackbar(
                        `Deleted tenant "${tenantName}"`,
                        async () => {
                            await DB.restoreTenant(id);
                            if (this.selectedApplicationId) {
                                await this.loadTenants();
                            } else {
                                await this.loadAllTenants();
                            }
                        }
                    );
                } catch (err) {
                    console.error('Error deleting tenant:', err);
                    alert('Failed to delete tenant: ' + err.message);
                }
            }
        },

        async restoreTenant(id) {
            try {
                await DB.restoreTenant(id);
                await this.loadTenants();
                this.showSnackbar('Tenant restored');
            } catch (err) {
                console.error('Error restoring tenant:', err);
                alert('Failed to restore tenant: ' + err.message);
            }
        },

        resetNewTenant() {
            this.newTenant = {
                name: '',
                description: ''
            };
        },

        getApplicationName(appId) {
            // First try to match by _id
            let app = this.applications.find(a => a._id === appId);
            // Fallback: match by databaseName (for legacy tenants using db name as appId)
            if (!app) {
                app = this.applications.find(a => a.database_name === appId);
            }
            return app ? app.name : appId || 'Unknown';
        },

        getTenantName(tenantId) {
            if (!tenantId) return '-';
            
            // Try direct lookup in tenantMap first
            let name = this.tenantMap.get(tenantId);
            if (name) return name;
            
            // Try matching against tenant _id with prefix (format: tenant_<id>)
            // Session documents store active_tenant_id as just the UUID
            const tenant = this.tenants.find(t => t._id === `tenant_${tenantId}`);
            if (tenant) {
                // Also update the map for future lookups
                this.tenantMap.set(tenantId, tenant.name);
                return tenant.name;
            }
            
            return tenantId;
        },

        getUserName(userId) {
            if (!userId) return 'Unknown';
            
            // Try direct _id match first
            let user = this.users.find(u => u._id === userId);
            if (user) return user.name;
            
            // Try matching against the hash part of user _id (format: user_<hash>)
            // Session documents store user_id as just the hash
            user = this.users.find(u => u._id === `user_${userId}`);
            if (user) return user.name;
            
            // If no match found, return placeholder
            return 'Unknown User';
        },

        getApplicationNameForUser(user) {
            if (!user || !user.personal_tenant_id) return '-';
            const tenant = this.tenants.find(t => t._id === user.personal_tenant_id);
            if (!tenant || !tenant.application_id) return '-';
            return this.getApplicationName(tenant.application_id);
        },
        // npub for a user doc, when derivable. MNA1-era docs carry the raw
        // nostr pubkey (64 hex chars) in `sub`; legacy Clerk-era docs have
        // opaque subs (`user_34tz...`) — no npub for those. Memoized: Alpine
        // re-evaluates x-text per render and bech32 encoding isn't free.
        userNpub(user) {
            const sub = user?.sub;
            if (typeof sub !== 'string' || !/^[0-9a-f]{64}$/i.test(sub)) return null;
            if (!this._npubCache) this._npubCache = new Map();
            if (!this._npubCache.has(sub)) {
                let npub = null;
                try { npub = window.encodeNpub?.(sub.toLowerCase()) || null; }
                catch (_) { /* malformed pubkey — fall through to null */ }
                this._npubCache.set(sub, npub);
            }
            return this._npubCache.get(sub);
        },

        getUserTenants(user) {
            try {
                console.log('getUserTenants called for:', user.name, 'tenant_ids:', user.tenant_ids);
                if (!user || !user.tenant_ids || !Array.isArray(user.tenant_ids)) {
                    console.log('No valid tenantIds array');
                    return [];
                }
                const userTenants = user.tenant_ids
                    .map(tenantId => this.tenants.find(t => t._id === tenantId))
                    .filter(tenant => tenant != null);
                console.log('Found tenants:', userTenants.length);
                return userTenants;
            } catch (error) {
                console.error('Error in getUserTenants:', error);
                return [];
            }
        },

        getUserApplications(user) {
            try {
                const tenants = this.getUserTenants(user);
                if (!Array.isArray(tenants)) return [];
                const appIds = [...new Set(tenants.map(t => t.application_id).filter(Boolean))];
                return appIds.map(appId => this.getApplicationName(appId));
            } catch (error) {
                console.error('Error in getUserApplications:', error);
                return [];
            }
        },

        // User operations
        async loadUsers() {
            try {
                this.users = await DB.getAllUsers();
                await this.loadDeletedUsers();
            } catch (err) {
                console.error('Failed to load users:', err);
                this.users = [];
            }
        },

        async loadDeletedUsers() {
            try {
                this.deletedUsers = await DB.getDeletedUsers();
            } catch (err) {
                console.error('Failed to load deleted users:', err);
                this.deletedUsers = [];
            }
        },



        openCreateUserDialog() {
            this.editingUser = null;
            this.resetNewUser();
            this.showAddUser = true;
        },

        editUser(user) {
            this.editingUser = user;
            this.newUser = {
                email: user.email,
                name: user.name
            };
            this.showAddUser = true;
        },

        cancelUserEdit() {
            this.showAddUser = false;
            this.editingUser = null;
            this.resetNewUser();
        },

        async saveUser() {
            if (!this.newUser.email || !this.newUser.email.trim()) {
                alert('User email is required');
                return;
            }
            if (!this.newUser.name || !this.newUser.name.trim()) {
                alert('User name is required');
                return;
            }

            try {
                if (this.editingUser) {
                    // Update existing
                    await DB.updateUser({
                        ...this.editingUser,
                        email: this.newUser.email,
                        name: this.newUser.name
                    });
                } else {
                    // Create new (personal tenant is created automatically)
                    await DB.addUser(this.newUser, null);
                }

                await this.loadUsers();
                this.cancelUserEdit();
            } catch (err) {
                console.error('Error saving user:', err);
                alert('Failed to save user: ' + err.message);
            }
        },

        async deleteUser(id) {
            const user = this.users.find(u => u._id === id);
            if (!user) return;

            const confirmed = await this.showConfirmation(
                'Delete User',
                `Delete "${user.name}"? This will also delete their personal tenant. You can restore it from trash.`,
                'Delete',
                true
            );

            if (confirmed) {
                try {
                    await DB.deleteUser(id);
                    const userName = user.name;
                    await this.loadUsers();
                    this.cancelUserEdit();

                    this.showSnackbar(
                        `Deleted user "${userName}"`,
                        async () => {
                            await DB.restoreUser(id);
                            await this.loadUsers();
                        }
                    );
                } catch (err) {
                    console.error('Error deleting user:', err);
                    alert('Failed to delete user: ' + err.message);
                }
            }
        },

        async restoreUser(id) {
            try {
                await DB.restoreUser(id);
                await this.loadUsers();
                this.showSnackbar('User restored');
            } catch (err) {
                console.error('Error restoring user:', err);
                alert('Failed to restore user: ' + err.message);
            }
        },

        resetNewUser() {
            this.newUser = {
                email: '',
                name: ''
            };
        },

        // Confirmation dialog helpers
        showConfirmation(title, message, confirmText = 'Confirm', isDangerous = false) {
            return new Promise((resolve) => {
                this.confirmationDialog = {
                    isOpen: true,
                    title,
                    message,
                    confirmText,
                    cancelText: 'Cancel',
                    action: resolve,
                    isDangerous
                };
            });
        },

        async confirmDialogAction(confirmed) {
            const action = this.confirmationDialog.action;
            this.confirmationDialog.isOpen = false;

            if (confirmed && action) {
                action(true);
            } else if (action) {
                action(false);
            }
        },

        // Snackbar helpers
        showSnackbar(message, undoAction, duration = 4000) {
            if (this.snackbar.timeout) {
                clearTimeout(this.snackbar.timeout);
            }

            this.snackbar = {
                isOpen: true,
                message,
                action: undoAction,
                timeout: setTimeout(() => {
                    this.snackbar.isOpen = false;
                }, duration)
            };
        },

        async snackbarUndo() {
            if (this.snackbar.action) {
                if (this.snackbar.timeout) {
                    clearTimeout(this.snackbar.timeout);
                }
                this.snackbar.isOpen = false;
                await this.snackbar.action();
            }
        },

        dismissSnackbar() {
            if (this.snackbar.timeout) {
                clearTimeout(this.snackbar.timeout);
            }
            this.snackbar.isOpen = false;
        },

        // Sync methods
        async enableSync() {
            // Validate URL is not empty or whitespace
            if (!this.options.couchDbUrl || this.options.couchDbUrl.trim() === '') {
                console.warn('[enableSync] Cannot enable sync: CouchDB URL is empty');
                this.syncError = 'Please configure CouchDB URL in Settings';
                return;
            }

            try {
                const success = await DB.setupSync(this.options.couchDbUrl);
                if (!success) {
                    this.syncError = 'Failed to connect to CouchDB server. Check URL.';
                }
            } catch (error) {
                console.error('[enableSync] Error setting up sync:', error);
                this.syncError = 'Failed to setup sync: ' + (error.message || 'Unknown error');
            }
        },

        disableSync() {
            DB.cancelSync();
            this.syncStatus = 'idle';
        },

        getSyncStatusText() {
            if (this.syncStatus === 'active') return 'Syncing...';
            if (this.syncStatus === 'error') return 'Sync Error';
            if (this.syncStatus === 'paused') return 'Connected';
            if (this.syncStatus === 'idle') return 'Not syncing';
            return 'Connected';
        },

        async saveOptions() {
            try {
                await DB.saveOptions(this.options);
                if (this.options.couchDbUrl && this.options.couchDbUrl.trim()) {
                    await this.enableSync();
                } else {
                    this.disableSync();
                }
            } catch (e) {
                console.error('Failed to save options:', e);
            }
        },

        // Audit Logs methods
        async loadAuditLogs(skip = 0) {
            this.auditLogsLoading = true;
            this.auditLogsError = null;
            this.auditLogsPagination.skip = skip;

            try {
                // Build query parameters
                const params = new URLSearchParams();
                params.append('limit', this.auditLogsPagination.limit);
                params.append('skip', skip);
                if (this.auditLogsFilters.action) params.append('action', this.auditLogsFilters.action);
                if (this.auditLogsFilters.status) params.append('status', this.auditLogsFilters.status);
                if (this.auditLogsFilters.user_id) params.append('user_id', this.auditLogsFilters.user_id);

                // Empty couchDbUrl → same-origin Pages proxy at /__api__.
                const base = (this.options.couchDbUrl || (location.origin + '/__api__')).replace(/\/+$/, '');
                const url = `${base}/api/auth-logs?${params}`;

                const response = await window.Auth.fetchWithAuth(url, {
                    method: 'GET',
                });

                if (!response.ok) {
                    const error = await response.json().catch(() => ({}));
                    this.auditLogsError = error.detail || `Failed to load logs (${response.status})`;
                    this.auditLogs = [];
                    this.auditLogsLoading = false;
                    return;
                }

                const data = await response.json();
                this.auditLogs = data.docs || [];

                // Server returns the filtered total so pagination is accurate.
                this.auditLogsPagination.total = data.total ?? (data.docs || []).length;
            } catch (err) {
                console.error('[loadAuditLogs] Error:', err);
                this.auditLogsError = err.message || 'Failed to load audit logs';
                this.auditLogs = [];
            } finally {
                this.auditLogsLoading = false;
            }
        },

        formatAuditLogTime(timestamp) {
            if (!timestamp) return '-';
            try {
                const date = new Date(timestamp);
                return date.toLocaleString();
            } catch (e) {
                return timestamp;
            }
        },

        // Nostr session info
        refreshNostrSession() {
            const a = window.Auth?._auth;
            if (!a) {
                this.nostrAccounts = [];
                return;
            }
            const typeLabels = { nip07: 'Browser Extension (NIP-07)', nip46: 'Remote Signer (NIP-46)', local: 'Dev Key (local)' };
            const status = window.Auth.getAuthStatus();
            this.nostrAccounts = a.listAccounts().map(acct => ({
                pubkey: acct.pubkey,
                npub: acct.npub,
                type: acct.type,
                typeLabel: typeLabels[acct.type] || acct.type,
                isActive: acct.isActive,
                // MNA1 has no token/expiry. "hasToken" tracks live auth state.
                hasToken: acct.isActive && status.isAuthenticated,
                tokenExpires: null,
            }));
        },

        async switchAccount(pubkey) {
            const a = window.Auth?._auth;
            if (!a) return;
            a.switchAccount(pubkey);
            this.refreshNostrSession();
        },

        async disconnectAccount(pubkey) {
            const a = window.Auth?._auth;
            if (!a) return;
            const npub = this.nostrAccounts.find(x => x.pubkey === pubkey)?.npub || pubkey.slice(0, 16);
            const isActive = a.getActivePubkey() === pubkey;
            const confirmed = await this.showConfirmation(
                'Disconnect',
                `Sign out ${npub.slice(0, 20)}...?`,
                'Sign Out',
                true,
            );
            if (confirmed) {
                // Log while the identity can still sign the report.
                await window.Auth.logAuthEvent('logout', 'success', { detail: npub });
                a.logout(pubkey);
                if (isActive) {
                    const remaining = a.listAccounts();
                    if (remaining.length > 0) {
                        await this.switchAccount(remaining[0].pubkey);
                    } else {
                        window.location.reload();
                    }
                }
                this.refreshNostrSession();
            }
        }
    }));
});
