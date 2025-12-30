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
            console.log('[setupSync] Initializing PouchDB sync...');

            // PROACTIVE HEALING: Check admin tenant state before syncing
            // This prevents 403 loops if the local doc is deleted
            try {
                console.log('🔍 Checking admin tenant state before sync...');
                let needHealing = false;
                let localRev = null;

                try {
                    const localDoc = await this.db.get('tenant_couch_sitter_admins');
                    if (localDoc.deletedAt || localDoc._deleted) {
                        console.log('⚠️ Local admin tenant is marked as deleted. Healing needed.');
                        needHealing = true;
                        localRev = localDoc._rev;
                    }
                } catch (err) {
                    if (err.status === 404) {
                        console.log('⚠️ Local admin tenant is missing/deleted. Healing needed.');
                        needHealing = true;
                        // Try to get rev if it was deleted
                        try {
                            const deletedDoc = await this.db.get('tenant_couch_sitter_admins', { rev: 'latest', deleted: 'ok' });
                            // Note: PouchDB might not support 'deleted: ok' in get(), but we can try
                            // Or just assume we need to handle the conflict if we put without rev
                        } catch (e) {
                            // ignore
                        }
                    }
                }

                if (needHealing) {
                    try {
                        const remoteDoc = await remoteDB.get('tenant_couch_sitter_admins');
                        console.log('✓ Found server version of admin tenant:', remoteDoc);

                        // We need to handle the revision carefully
                        // If we have a local deleted stub, we need its rev to overwrite it
                        // If we don't provide a rev, and one exists, we get a conflict

                        // Let's try to get the latest local rev including deleted
                        try {
                            const allDocs = await this.db.allDocs({ keys: ['tenant_couch_sitter_admins'], include_docs: true });
                            if (allDocs.rows.length > 0 && allDocs.rows[0].value) {
                                localRev = allDocs.rows[0].value.rev;
                            }
                        } catch (e) { console.warn('Could not fetch local rev:', e); }

                        if (localRev) {
                            remoteDoc._rev = localRev;
                        } else {
                            delete remoteDoc._rev;
                        }

                        await this.db.put(remoteDoc);
                        console.log('✓ Proactively healed local admin tenant!');
                    } catch (healErr) {
                        console.warn('Failed to proactively heal admin tenant (maybe server doc missing?):', healErr);
                    }
                }
            } catch (preCheckErr) {
                console.warn('Error during proactive admin tenant check:', preCheckErr);
            }

            const sync = this.db.sync(remoteDB, {
                live: true,
                retry: true,
                batch_size: 100,
                batches_limit: 10
            });

            this.syncHandler = sync;

            // Helper function to heal admin tenant
            const healAdminTenant = async () => {
                console.log('⚠️ Attempting to heal admin tenant...');
                try {
                    // 1. Fetch the correct document from the remote DB directly
                    const remoteDoc = await remoteDB.get('tenant_couch_sitter_admins');
                    console.log('✓ Fetched server version of admin tenant:', remoteDoc);

                    // 2. Force update local DB with server version
                    try {
                        let localRev;
                        try {
                            const localDoc = await this.db.get('tenant_couch_sitter_admins');
                            localRev = localDoc._rev;
                        } catch (e) {
                            // If missing or deleted, try to get deleted rev
                            try {
                                const deletedDoc = await this.db.get('tenant_couch_sitter_admins', { rev: 'latest', deleted: 'ok' }); // PouchDB specific options might vary, usually {revs: true} or open_revs
                                // Actually, just fetching with ID might fail if deleted.
                                // Let's try to get changes to find the rev?
                                // Or just use the error from the failed put if we try to insert?
                                // Let's try to find the leaf rev.
                                const allDocs = await this.db.allDocs({ keys: ['tenant_couch_sitter_admins'], include_docs: true });
                                if (allDocs.rows.length > 0 && allDocs.rows[0].value) {
                                    localRev = allDocs.rows[0].value.rev;
                                }
                            } catch (revErr) {
                                console.log('Could not find local rev, assuming new insert');
                            }
                        }

                        if (localRev) {
                            remoteDoc._rev = localRev;
                        } else {
                            delete remoteDoc._rev;
                        }

                        await this.db.put(remoteDoc);
                        console.log('✓ Successfully healed local admin tenant! Sync should recover.');
                        return true;
                    } catch (updateErr) {
                        // If conflict, we might need to try again or force
                        console.error('Failed to update local doc during healing:', updateErr);
                        if (updateErr.status === 409) {
                            // Conflict means we missed the rev.
                            console.log('Conflict during healing, retrying...');
                            // ... could implement retry
                        }
                    }
                } catch (healErr) {
                    console.error('Failed to heal admin tenant (fetch remote failed):', healErr);
                }
                return false;
            };

            sync.on('change', (info) => {
                if (this.syncHandler !== sync) return;
                console.log('Sync change:', info);
                console.log('Direction:', info.direction, 'Docs changed:', info.change?.docs?.length || 0);
                this.syncStatus = 'active';
                // Dispatch event for UI to listen
                window.dispatchEvent(new CustomEvent('db-sync-change', {
                    detail: { info }
                }));
            })
                .on('paused', async (err) => {
                    if (this.syncHandler !== sync) return;
                    console.log('Sync paused', err ? `with error: ${JSON.stringify(err)}` : '(waiting for changes)');

                    // Check for 403 in paused state (PouchDB might pause on error)
                    if (err && (err.status === 403 || err.name === 'forbidden')) {
                        console.log('⚠️ Sync paused with 403/Forbidden. Checking if healing is needed...');
                        await healAdminTenant();
                    }

                    this.syncStatus = err ? 'error' : 'paused';
                    window.dispatchEvent(new CustomEvent('db-sync-paused', {
                        detail: { error: err }
                    }));
                })
                .on('active', () => {
                    if (this.syncHandler !== sync) return;
                    console.log('Sync active');
                    this.syncStatus = 'active';
                    window.dispatchEvent(new CustomEvent('db-sync-active'));
                })
                .on('denied', async (err) => {
                    if (this.syncHandler !== sync) return;
                    console.error('Sync denied:', err);

                    // Check for admin tenant denial
                    if (err && err.doc && err.doc._id === 'tenant_couch_sitter_admins') {
                        await healAdminTenant();
                    }

                    this.syncStatus = 'error';
                    window.dispatchEvent(new CustomEvent('db-sync-error', {
                        detail: { error: err }
                    }));
                })
                .on('complete', (info) => {
                    if (this.syncHandler !== sync) {
                        console.log('Ignored complete event from cancelled sync');
                        return;
                    }
                    console.log('Sync complete:', info);
                    this.syncStatus = 'complete';
                    window.dispatchEvent(new CustomEvent('db-sync-complete', {
                        detail: { info }
                    }));
                })
                .on('error', async (err) => {
                    if (this.syncHandler !== sync) return;
                    console.error('Sync error:', err);

                    // Check for 403 error
                    if (err && (err.status === 403 || err.message?.includes('Forbidden') || err.result?.status === 403)) {
                        console.log('⚠️ Sync error 403/Forbidden. Attempting to heal...');
                        await healAdminTenant();
                    }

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
            console.log('[getAllTenants] Query returned', result.rows.length, 'rows');
            
            const tenants = result.rows
                .map(row => row.doc)
                .filter(doc => doc.type === 'tenant' && !doc.deletedAt);
            
            console.log('[getAllTenants] After filtering for type=tenant and !deletedAt:', tenants.length);
            console.log('[getAllTenants] Raw rows sample:', result.rows.slice(0, 3).map(r => ({
                id: r.doc?._id,
                type: r.doc?.type,
                name: r.doc?.name,
                deleted: !!r.doc?.deletedAt
            })));
            
            return tenants.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } catch (err) {
            console.error('Error fetching tenants:', err);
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
    },

    // Session operations
    async getAllSessions() {
        try {
            console.log('[getAllSessions] Querying sessions with startkey: sess_');
            const result = await this.db.allDocs({
                include_docs: true,
                startkey: 'sess_',
                endkey: 'sess_\uffff'
            });
            
            console.log('[getAllSessions] Raw result rows:', result.rows.length);
            
            const sessions = result.rows
                .map(row => row.doc)
                .filter(doc => doc && doc.type === 'session' && !doc.deletedAt);
            
            console.log('[getAllSessions] After filter - found', sessions.length, 'sessions');
            console.log('[getAllSessions] Sample rows:', result.rows.slice(0, 3).map(r => ({
                id: r.doc?._id,
                type: r.doc?.type,
                hasType: !!r.doc?.type,
                hasDeletedAt: !!r.doc?.deletedAt
            })));
            
            return sessions.sort((a, b) => {
                const timeA = new Date(a.created_at || a.createdAt || 0);
                const timeB = new Date(b.created_at || b.createdAt || 0);
                return timeB - timeA;
            });
        } catch (err) {
            console.error('Error fetching sessions:', err);
            return [];
        }
    },

    async deleteSession(id) {
        try {
            const session = await this.db.get(id);
            await this.db.remove(session);
            console.log('Session deleted:', id);
            return true;
        } catch (err) {
            console.error('Error deleting session:', err);
            throw err;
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
