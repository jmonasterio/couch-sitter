// Alpine.js main application
document.addEventListener('alpine:init', () => {
    Alpine.data('couch_sitter', () => ({
        // State
        currentView: 'apps',
        applications: [],
        deletedApplications: [],
        tenants: [],
        deletedTenants: [],
        users: [],
        deletedUsers: [],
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

        // Form data
        newApplication: {
            name: '',
            description: '',
            databaseName: '',
            clerkIssuerId: ''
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

        // Initialize
        async init() {
            await this.loadOptions();
            await this.loadApplications();
            await this.loadAllTenants();
            await this.loadUsers();
            await this.loadDeletedTenants();
            this.isLoading = false;

            // Setup sync if URL is configured
            if (this.options.couchDbUrl) {
                await this.enableSync();
            }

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
                clerkIssuerId: app.clerkIssuerId || ''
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
                        clerkIssuerId: this.newApplication.clerkIssuerId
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
            } catch (err) {
                console.error('Failed to load tenants:', err);
                this.tenants = [];
            }
            // Always reload all deleted tenants (needed for trash section)
            await this.loadDeletedTenants();
        },

        async loadAllTenants() {
            try {
                this.tenants = await DB.getAllTenants();
                console.log('Loaded all tenants:', this.tenants.length);
            } catch (err) {
                console.error('Failed to load tenants:', err);
                this.tenants = [];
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
            const app = this.applications.find(a => a._id === appId);
            return app ? app.name : 'Unknown';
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
            console.log('openCreateUserDialog called, filter:', this.userApplicationFilter);
            if (!this.userApplicationFilter) {
                alert('Please select an application first');
                return;
            }
            this.editingUser = null;
            this.resetNewUser();
            this.showAddUser = true;
            console.log('Dialog opened');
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
            if (!this.newUser.email.trim()) {
                alert('User email is required');
                return;
            }
            if (!this.newUser.name.trim()) {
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

        async getUserTenants(userId) {
            try {
                return await DB.getTenantsForUser(userId);
            } catch (err) {
                console.error('Error fetching user tenants:', err);
                return [];
            }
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
            if (DB.getSyncStatus() === 'active') return 'Syncing...';
            if (DB.getSyncStatus() === 'error') return 'Sync Error';
            if (DB.getSyncStatus() === 'paused') return 'Connected';
            if (DB.getSyncStatus() === 'idle') return 'Not syncing';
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
        }
    }));
});
