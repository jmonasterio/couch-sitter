// Database initialization and helper functions
const DB = {
    db: null,
    optionsDb: null,
    syncHandler: null,
    syncStatus: 'idle',
    clerkReady: false,

    // Wait for Clerk to be ready and user to be signed in
    async waitForClerk(maxWait = 30000) {
        const startTime = Date.now();

        console.log('[waitForClerk] Starting to wait for Clerk...');

        // First, wait for Clerk to be loaded
        while (!window.Clerk && Date.now() - startTime < maxWait) {
            console.log('[waitForClerk] Waiting for window.Clerk to exist...');
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        if (!window.Clerk) {
            console.error('[waitForClerk] Clerk failed to load within timeout');
            return false;
        }

        console.log('[waitForClerk] Clerk loaded, waiting for sign-in...');

        // Then wait for user to be signed in
        while (!window.Clerk.isSignedIn && Date.now() - startTime < maxWait) {
            console.log('[waitForClerk] Waiting for user to be signed in...', {
                isSignedIn: window.Clerk.isSignedIn,
                user: window.Clerk.user ? window.Clerk.user.id : 'none'
            });
            await new Promise(resolve => setTimeout(resolve, 500));
        }

        const result = !!window.Clerk?.isSignedIn;
        console.log('[waitForClerk] Final result:', result);
        return result;
    },

    // Check if user is signed in
    isClerkSignedIn() {
        const signedIn = window.Clerk?.isSignedIn === true;

        return signedIn;
    },

    // Get Clerk token with retry
    async getClerkToken() {
        try {
            // Check if user is signed in
            if (!this.isClerkSignedIn()) {
                console.warn('User not signed in with Clerk - cannot get token');
                return null;
            }

            // Wait for Clerk to be ready if needed
            if (!window.Clerk?.session) {
                await this.waitForClerk();
            }

            // Get the token
            const jwt = await window.Clerk?.session?.getToken();
            if (!jwt) {
                console.warn('Clerk session exists but getToken() returned null/undefined');
                return null;
            }
            return jwt;
        } catch (err) {
            console.warn('Could not get Clerk token:', err.message || err);
            return null;
        }
    },

    init() {
        const self = this; // Capture context for fetch handler
        this.db = new PouchDB('couch-sitter', {
            fetch: async (url, opts) => {
                try {
                    console.debug('[PouchDB fetch]', {
                        url,
                        method: opts.method || 'GET',
                        hasAuth: !!opts.headers?.Authorization,
                        userSignedIn: self.isClerkSignedIn()
                    });

                    // Get JWT from Clerk (wait for it to be ready)
                    const jwt = await self.getClerkToken();
                    if (jwt) {
                        // Create new object to avoid mutating frozen opts
                        const newOpts = {
                            ...opts,
                            headers: {
                                ...opts.headers,
                                Authorization: `Bearer ${jwt}`
                            }
                        };
                        console.debug('[PouchDB fetch] Added Authorization header');
                        return PouchDB.fetch(url, newOpts);
                    } else {
                        console.warn('[PouchDB fetch] No Clerk token available for request to', url);
                        return PouchDB.fetch(url, opts);
                    }
                } catch (err) {
                    console.warn('[PouchDB fetch] Error getting Clerk token:', err);
                    return PouchDB.fetch(url, opts);
                }
            }
        });

        // Local-only options database, never synced
        this.optionsDb = new PouchDB('couch_sitter_options');
    },

    // Setup sync with remote CouchDB
    async setupSync(couchDbUrl) {
        if (!couchDbUrl || !couchDbUrl.trim()) {
            this.cancelSync();
            return;
        }

        console.log('[setupSync] Starting sync setup with URL:', couchDbUrl);

        // Wait for Clerk to be loaded and user to be signed in
        console.log('[setupSync] Waiting for Clerk to be ready...');
        const clerkReady = await this.waitForClerk(30000); // 30 second timeout

        if (!clerkReady) {
            console.error('Cannot setup sync: Clerk not ready or user not signed in after timeout');
            window.dispatchEvent(new CustomEvent('db-sync-error', {
                detail: { error: { message: 'Clerk authentication not ready. Please ensure you are signed in and refresh the page.' } }
            }));
            return false;
        }

        console.log('[setupSync] Clerk is ready! User is signed in.');
        console.log('[setupSync] Clerk status:', {
            isLoaded: !!window.Clerk,
            isSignedIn: this.isClerkSignedIn(),
            hasSession: !!window.Clerk?.session,
            user: window.Clerk.user ? window.Clerk.user.id : 'none'
        });

        // Cancel existing sync if any
        this.cancelSync();

        try {
            // Ensure URL doesn't end with slash
            // User should enter just the base proxy URL (e.g., http://localhost:8000)
            // We will always append /couch-sitter to it
            let baseUrl = couchDbUrl.replace(/\/$/, '').trim();

            // Validate that we have a proper URL after cleanup
            if (!baseUrl || baseUrl === '') {
                console.error('[setupSync] Invalid or empty CouchDB URL after cleanup. Original:', couchDbUrl);
                window.dispatchEvent(new CustomEvent('db-sync-error', {
                    detail: { error: { message: 'Please configure a valid CouchDB URL in Settings (cannot be empty)' } }
                }));
                return false;
            }

            // IMPORTANT: Always use /couch-sitter as the database name
            // Do NOT allow user to configure this - it must always be couch-sitter
            const dbName = 'couch-sitter';

            // Configure remote DB options
            // Authentication via JWT token header
            const self = this; // Capture context for fetch handler
            const remoteOptions = {
                skip_setup: true, // Don't try to create DB if it doesn't exist
                fetch: async (url, opts) => {
                    try {
                        console.debug('[Sync fetch]', {
                            url,
                            method: opts.method || 'GET',
                            hasAuth: !!opts.headers?.Authorization,
                            userSignedIn: self.isClerkSignedIn()
                        });

                        // Add JWT token to all sync requests (wait for Clerk to be ready)
                        const jwt = await self.getClerkToken();
                        if (jwt) {
                            // Create new object to avoid mutating frozen opts
                            const newOpts = {
                                ...opts,
                                headers: {
                                    ...opts.headers,
                                    Authorization: `Bearer ${jwt}`
                                }
                            };
                            console.debug('[Sync fetch] Added Authorization header');
                            return PouchDB.fetch(url, newOpts);
                        } else {
                            console.warn('[Sync fetch] No Clerk token available for sync request to', url);
                            return PouchDB.fetch(url, opts);
                        }
                    } catch (err) {
                        console.warn('[Sync fetch] Could not get Clerk token for sync:', err);
                        return PouchDB.fetch(url, opts);
                    }
                }
            };

            const remoteDB = new PouchDB(`${baseUrl}/${dbName}`, remoteOptions);

            // Test connection first
            remoteDB.info().then(info => {
                console.log('✓ Remote DB connected:', info);
            }).catch(err => {
                console.error('✗ Failed to connect to remote DB:', err);
                window.dispatchEvent(new CustomEvent('db-sync-error', {
                    detail: { error: { message: 'Connection failed. Check CORS settings and URL format.' } }
                }));
            });

            // Setup bidirectional continuous sync
            // Setup bidirectional continuous sync
            this.syncHandler = this.db.sync(remoteDB, {
                live: true,
                retry: true,
                batch_size: 100,
                batches_limit: 10
            })
                .on('change', (info) => {
                    console.log('Sync change:', info);
                    console.log('Direction:', info.direction, 'Docs changed:', info.change?.docs?.length || 0);
                    this.syncStatus = 'active';
                    // Dispatch event for UI to listen
                    window.dispatchEvent(new CustomEvent('db-sync-change', {
                        detail: { info }
                    }));
                })
                .on('paused', (err) => {
                    console.log('Sync paused', err ? `with error: ${err}` : '(waiting for changes)');
                    this.syncStatus = err ? 'error' : 'paused';
                    window.dispatchEvent(new CustomEvent('db-sync-paused', {
                        detail: { error: err }
                    }));
                })
                .on('active', () => {
                    console.log('Sync active');
                    this.syncStatus = 'active';
                })
                .on('denied', (err) => {
                    console.error('Sync denied:', err);
                    this.syncStatus = 'error';
                    window.dispatchEvent(new CustomEvent('db-sync-error', {
                        detail: { error: err }
                    }));
                })
                .on('complete', (info) => {
                    console.log('Sync complete:', info);
                    this.syncStatus = 'complete';
                })
                .on('error', (err) => {
                    console.error('Sync error:', err);
                    this.syncStatus = 'error';
                    window.dispatchEvent(new CustomEvent('db-sync-error', {
                        detail: { error: err }
                    }));
                });

            console.log('CouchDB sync setup complete for:', baseUrl);
            return true;
        } catch (err) {
            console.error('Failed to setup CouchDB sync:', err);
            return false;
        }
    },

    // Cancel all active sync
    cancelSync() {
        if (this.syncHandler) {
            this.syncHandler.cancel();
            this.syncHandler = null;
            this.syncStatus = 'idle';
        }
        console.log('CouchDB sync cancelled');
    },

    // Get sync status
    getSyncStatus() {
        return this.syncStatus;
    },

    // Options operations (local-only, never synced)
    async getOptions() {
        try {
            const doc = await this.optionsDb.get('app_options');
            return doc.options || {};
        } catch (err) {
            if (err.status === 404) {
                return {}; // No options saved yet
            }
            throw err;
        }
    },

    async saveOptions(options) {
        try {
            const doc = await this.optionsDb.get('app_options');
            doc.options = options;
            await this.optionsDb.put(doc);
        } catch (err) {
            if (err.status === 404) {
                // Create new document
                await this.optionsDb.put({
                    _id: 'app_options',
                    options: options
                });
            } else {
                throw err;
            }
        }
    },

    // Application operations
    async getAllApplications() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'app_',
                endkey: 'app_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'application' && !doc.deletedAt)
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching applications:', err);
            return [];
        }
    },

    async getDeletedApplications() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'app_',
                endkey: 'app_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'application' && doc.deletedAt)
                .sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
        } catch (err) {
            console.error('Error fetching deleted applications:', err);
            return [];
        }
    },

    async getApplication(id) {
        try {
            return await this.db.get(id);
        } catch (err) {
            console.error('Error fetching application:', err);
            return null;
        }
    },

    async addApplication(app) {
        const doc = {
            _id: 'app_' + Date.now(),
            type: 'application',
            name: app.name,
            description: app.description || '',
            databaseName: app.databaseName || app.name.toLowerCase().replace(/\s+/g, '_'),
            clerkIssuerId: app.clerkIssuerId || '',
            createdAt: new Date().toISOString()
        };
        try {
            console.log('Adding application:', doc);
            const result = await this.db.put(doc);
            console.log('Application added:', result);
            return result;
        } catch (err) {
            console.error('Error adding application:', err);
            throw err;
        }
    },

    async updateApplication(app) {
        try {
            // Fetch latest version to ensure _rev is current (prevents 409 conflicts)
            const latest = await this.db.get(app._id);
            app._rev = latest._rev;
            app.updatedAt = new Date().toISOString();
            const result = await this.db.put(app);
            console.log('Application updated:', result);
            return result;
        } catch (err) {
            console.error('Error updating application:', err);
            throw err;
        }
    },

    async deleteApplication(id) {
        try {
            const doc = await this.db.get(id);
            doc.deletedAt = new Date().toISOString();
            const result = await this.db.put(doc);
            console.log('Application deleted:', result);
            return result;
        } catch (err) {
            console.error('Error deleting application:', err);
            throw err;
        }
    },

    async restoreApplication(id) {
        try {
            const doc = await this.db.get(id);
            delete doc.deletedAt;
            const result = await this.db.put(doc);
            console.log('Application restored:', result);
            return result;
        } catch (err) {
            console.error('Error restoring application:', err);
            throw err;
        }
    },

    // Tenant operations
    async getAllTenants() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'tenant_',
                endkey: 'tenant_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'tenant' && !doc.deletedAt)
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching tenants:', err);
            return [];
        }
    },

    async getAllTenants() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'tenant_',
                endkey: 'tenant_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'tenant' && !doc.deletedAt)
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching all tenants:', err);
            return [];
        }
    },

    async getTenantsByApplication(applicationId) {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'tenant_',
                endkey: 'tenant_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'tenant' && doc.applicationId === applicationId && !doc.deletedAt)
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching tenants for application:', err);
            return [];
        }
    },

    async getDeletedTenants() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'tenant_',
                endkey: 'tenant_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'tenant' && doc.deletedAt)
                .sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
        } catch (err) {
            console.error('Error fetching deleted tenants:', err);
            return [];
        }
    },

    async getTenant(id) {
        try {
            return await this.db.get(id);
        } catch (err) {
            console.error('Error fetching tenant:', err);
            return null;
        }
    },

    async addTenant(tenant, applicationId) {
        const doc = {
            _id: 'tenant_' + Date.now(),
            type: 'tenant',
            name: tenant.name,
            description: tenant.description || '',
            applicationId: applicationId || 'personal',
            createdAt: new Date().toISOString()
        };
        try {
            console.log('Adding tenant:', doc);
            const result = await this.db.put(doc);
            console.log('Tenant added:', result);
            return result;
        } catch (err) {
            console.error('Error adding tenant:', err);
            throw err;
        }
    },

    async updateTenant(tenant) {
        try {
            // Fetch latest version to ensure _rev is current (prevents 409 conflicts)
            const latest = await this.db.get(tenant._id);
            tenant._rev = latest._rev;
            tenant.updatedAt = new Date().toISOString();
            // Note: applicationId cannot be changed
            const result = await this.db.put(tenant);
            console.log('Tenant updated:', result);
            return result;
        } catch (err) {
            console.error('Error updating tenant:', err);
            throw err;
        }
    },

    async deleteTenant(id) {
        try {
            const doc = await this.db.get(id);
            doc.deletedAt = new Date().toISOString();
            const result = await this.db.put(doc);
            console.log('Tenant deleted:', result);
            return result;
        } catch (err) {
            console.error('Error deleting tenant:', err);
            throw err;
        }
    },

    async restoreTenant(id) {
        try {
            const doc = await this.db.get(id);
            delete doc.deletedAt;
            const result = await this.db.put(doc);
            console.log('Tenant restored:', result);
            return result;
        } catch (err) {
            console.error('Error restoring tenant:', err);
            throw err;
        }
    },

    // User operations
    async getAllUsers() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'user_',
                endkey: 'user_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'user' && !doc.deletedAt)
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching users:', err);
            return [];
        }
    },

    async getUsersByApplication(applicationId) {
        try {
            // Get all tenants for this app
            const tenantResult = await this.db.allDocs({
                include_docs: true,
                startkey: 'tenant_',
                endkey: 'tenant_\uffff'
            });
            const appTenants = tenantResult.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'tenant' && doc.applicationId === applicationId);

            // Get all users and filter by those in app tenants
            const userResult = await this.db.allDocs({
                include_docs: true,
                startkey: 'user_',
                endkey: 'user_\uffff'
            });
            const appTenantIds = new Set(appTenants.map(t => t._id));
            return userResult.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'user' && !doc.deletedAt && doc.tenantIds &&
                    doc.tenantIds.some(tid => appTenantIds.has(tid)))
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching users for application:', err);
            return [];
        }
    },

    async getDeletedUsers() {
        try {
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'user_',
                endkey: 'user_\uffff'
            });
            return result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'user' && doc.deletedAt)
                .sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
        } catch (err) {
            console.error('Error fetching deleted users:', err);
            return [];
        }
    },

    async getUser(id) {
        try {
            return await this.db.get(id);
        } catch (err) {
            console.error('Error fetching user:', err);
            return null;
        }
    },

    async addUser(user, applicationId) {
        try {
            // Create personal tenant first
            const personalTenantId = 'tenant_' + Date.now();
            const personalTenant = {
                _id: personalTenantId,
                type: 'tenant',
                name: (user.name || user.email) + ' (Personal)',
                description: 'Personal tenant',
                applicationId: applicationId || null,
                isPersonal: true,
                userId: null, // Will be set after user is created
                createdAt: new Date().toISOString()
            };

            // Create user document
            const userId = 'user_' + Date.now();
            const userDoc = {
                _id: userId,
                type: 'user',
                email: user.email,
                name: user.name,
                personalTenantId: personalTenantId,
                tenantIds: [personalTenantId],
                createdAt: new Date().toISOString()
            };

            // Link tenant to user
            personalTenant.userId = userId;

            // Save both documents
            console.log('Adding user and personal tenant:', { userDoc, personalTenant });
            await this.db.put(personalTenant);
            const result = await this.db.put(userDoc);
            console.log('User added:', result);
            return result;
        } catch (err) {
            console.error('Error adding user:', err);
            throw err;
        }
    },

    async updateUser(user) {
        try {
            // Fetch latest version to ensure _rev is current (prevents 409 conflicts)
            const latest = await this.db.get(user._id);
            user._rev = latest._rev;
            user.updatedAt = new Date().toISOString();
            // Note: personalTenantId and tenantIds should not be changed via updateUser
            const result = await this.db.put(user);
            console.log('User updated:', result);
            return result;
        } catch (err) {
            console.error('Error updating user:', err);
            throw err;
        }
    },

    async deleteUser(id) {
        try {
            const doc = await this.db.get(id);
            doc.deletedAt = new Date().toISOString();
            const result = await this.db.put(doc);

            // Also soft delete the personal tenant
            if (doc.personalTenantId) {
                try {
                    const personalTenant = await this.db.get(doc.personalTenantId);
                    personalTenant.deletedAt = new Date().toISOString();
                    await this.db.put(personalTenant);
                } catch (err) {
                    console.warn('Could not delete personal tenant:', err);
                }
            }

            console.log('User deleted:', result);
            return result;
        } catch (err) {
            console.error('Error deleting user:', err);
            throw err;
        }
    },

    async restoreUser(id) {
        try {
            const doc = await this.db.get(id);
            delete doc.deletedAt;
            const result = await this.db.put(doc);

            // Also restore the personal tenant
            if (doc.personalTenantId) {
                try {
                    const personalTenant = await this.db.get(doc.personalTenantId);
                    delete personalTenant.deletedAt;
                    await this.db.put(personalTenant);
                } catch (err) {
                    console.warn('Could not restore personal tenant:', err);
                }
            }

            console.log('User restored:', result);
            return result;
        } catch (err) {
            console.error('Error restoring user:', err);
            throw err;
        }
    },

    async addUserToTenant(userId, tenantId) {
        try {
            const user = await this.db.get(userId);
            if (!user.tenantIds) {
                user.tenantIds = [];
            }
            if (!user.tenantIds.includes(tenantId)) {
                user.tenantIds.push(tenantId);
                const result = await this.db.put(user);
                console.log('User added to tenant:', result);
                return result;
            }
            return null;
        } catch (err) {
            console.error('Error adding user to tenant:', err);
            throw err;
        }
    },

    async removeUserFromTenant(userId, tenantId) {
        try {
            const user = await this.db.get(userId);
            if (user.personalTenantId === tenantId) {
                throw new Error('Cannot remove user from personal tenant');
            }
            if (user.tenantIds) {
                user.tenantIds = user.tenantIds.filter(tid => tid !== tenantId);
                const result = await this.db.put(user);
                console.log('User removed from tenant:', result);
                return result;
            }
            return null;
        } catch (err) {
            console.error('Error removing user from tenant:', err);
            throw err;
        }
    },

    async getTenantsForUser(userId) {
        try {
            const user = await this.db.get(userId);
            if (!user.tenantIds) {
                return [];
            }
            const tenants = [];
            for (const tenantId of user.tenantIds) {
                try {
                    const tenant = await this.db.get(tenantId);
                    if (!tenant.deletedAt) {
                        tenants.push(tenant);
                    }
                } catch (err) {
                    console.warn('Could not fetch tenant:', tenantId);
                }
            }
            return tenants;
        } catch (err) {
            console.error('Error fetching tenants for user:', err);
            return [];
        }
    }
};

// Initialize database on load
DB.init();

// Cleanup on page unload to prevent multiple sync handlers
window.addEventListener('beforeunload', () => {
    console.log('[DB] Page unloading, cancelling sync...');
    DB.cancelSync();
});
