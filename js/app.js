// Alpine.js main application
document.addEventListener('alpine:init', () => {
    Alpine.data('couch_sitter', () => ({
        // State
        currentView: 'apps',
        applications: [],
        deletedApplications: [],
        tenants: [],
        deletedTenants: [],
        tenantMap: new Map(), // O(1) lookup by tenantId
        users: [],
        deletedUsers: [],
        sessions: [],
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
            clerkIssuerId: '',
            clerkSecretKey: ''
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
              await this.loadOptions();
              await this.loadApplications();
              await this.loadAllTenants();
              await this.loadUsers();
              await this.loadDeletedTenants();
              await this.loadSessions();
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

             // Listen for sync changes to update UI
            window.addEventListener('db-sync-change', async (e) => {
                const info = e.detail.info;
                if (info && info.direction === 'pull') {
                    console.log('Remote changes received, reloading data...');
                    // Reload all data to reflect remote changes
                    // We could be more selective based on changed docs, but this is safer for now
                    await this.loadApplications();
                    await this.loadAllTenants();
                    await this.loadUsers();
                    await this.loadDeletedTenants();
                    await this.loadDeletedUsers();
                }
            });

            // Listen for sync status changes
            window.addEventListener('db-sync-change', () => {
                this.syncStatus = 'active';
            });

            window.addEventListener('db-sync-paused', (e) => {
                this.syncStatus = e.detail.error ? 'error' : 'paused';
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
                if (!this.options.couchDbUrl) {
                    console.log('🔧 Setting default CouchDB URL');
                    this.options.couchDbUrl = 'http://localhost:5985';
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

        resetNewApplication() {
            this.newApplication = {
                name: '',
                description: '',
                databaseName: '',
                clerkIssuerId: '',
                clerkSecretKey: ''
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
                databaseName: app.databaseName || '',
                clerkIssuerId: app.clerkIssuerId || '',
                clerkSecretKey: app.clerkSecretKey || ''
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
                        clerkIssuerId: this.newApplication.clerkIssuerId,
                        clerkSecretKey: this.newApplication.clerkSecretKey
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
                clerkIssuerId: ''
            };
        },

        // Tenant operations
        async loadTenants() {
            try {
                if (this.tenantApplicationFilter) {
                    this.tenants = await DB.getTenantsByApplication(this.tenantApplicationFilter);
                } else {
                    this.tenants = await DB.getAllTenants();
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
                console.log('Tenant list:', this.tenants.map(t => ({ id: t._id, name: t.name, deleted: !!t.deletedAt })));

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
                app = this.applications.find(a => a.databaseName === appId);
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
            if (!user || !user.personalTenantId) return '-';
            const tenant = this.tenants.find(t => t._id === user.personalTenantId);
            if (!tenant || !tenant.applicationId) return '-';
            return this.getApplicationName(tenant.applicationId);
        },

        getUserTenants(user) {
            try {
                console.log('getUserTenants called for:', user.name, 'tenantIds:', user.tenantIds);
                if (!user || !user.tenantIds || !Array.isArray(user.tenantIds)) {
                    console.log('No valid tenantIds array');
                    return [];
                }
                const userTenants = user.tenantIds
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
                const appIds = [...new Set(tenants.map(t => t.applicationId).filter(Boolean))];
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
                console.log('[loadAuditLogs] Starting...');
                
                // Build query parameters
                const params = new URLSearchParams();
                params.append('limit', this.auditLogsPagination.limit);
                params.append('skip', skip);
                if (this.auditLogsFilters.action) params.append('action', this.auditLogsFilters.action);
                if (this.auditLogsFilters.status) params.append('status', this.auditLogsFilters.status);
                if (this.auditLogsFilters.user_id) params.append('user_id', this.auditLogsFilters.user_id);

                console.log('[loadAuditLogs] CouchDB URL:', this.options.couchDbUrl);
                console.log('[loadAuditLogs] Query params:', params.toString());

                // Get JWT token
                console.log('[loadAuditLogs] Getting JWT token...');
                const token = await window.Clerk.session.getToken();
                console.log('[loadAuditLogs] Token received:', token ? 'yes' : 'no');
                
                if (!token) {
                    this.auditLogsError = 'Not authenticated';
                    this.auditLogsLoading = false;
                    return;
                }

                // Fetch logs from proxy endpoint
                const url = `${this.options.couchDbUrl}/admin/auth-logs?${params}`;
                console.log('[loadAuditLogs] Fetching from:', url);
                
                const response = await fetch(url, {
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json'
                    }
                });

                console.log('[loadAuditLogs] Response status:', response.status);

                if (!response.ok) {
                    const error = await response.json().catch(() => ({}));
                    console.error('[loadAuditLogs] Error response:', error);
                    this.auditLogsError = error.detail || `Failed to load logs (${response.status})`;
                    this.auditLogs = [];
                    this.auditLogsLoading = false;
                    return;
                }

                const data = await response.json();
                console.log('[loadAuditLogs] Data received:', data);
                this.auditLogs = data.docs || [];
                
                // Don't show total count - just show what we got
                this.auditLogsPagination.total = data.docs.length;

                console.log(`[loadAuditLogs] Loaded ${this.auditLogs.length} audit logs`);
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

        // Sessions methods
        async loadSessions() {
            try {
                this.sessions = await DB.getAllSessions();
            } catch (err) {
                console.error('Failed to load sessions:', err);
                this.sessions = [];
            }
        },

        getSessionApplicationId(session) {
            if (!session) return null;
            const tenantId = session.active_tenant_id || session.tenantId;
            if (!tenantId) return null;
            const tenant = this.tenants.find(t => t._id === tenantId);
            return tenant ? tenant.applicationId : null;
        },

        async deleteSession(id) {
            const session = this.sessions.find(s => s._id === id);
            if (!session) return;

            const confirmed = await this.showConfirmation(
                'Delete Session',
                `Hard delete session for user ${session.user_id || session.userId || 'unknown'}? This will remove the document permanently.`,
                'Delete',
                true
            );

            if (confirmed) {
                try {
                    await DB.deleteSession(id);
                    await this.loadSessions();
                    this.showSnackbar('Session permanently deleted');
                } catch (err) {
                    console.error('Error deleting session:', err);
                    alert('Failed to delete session: ' + err.message);
                }
            }
        }
    }));
});
