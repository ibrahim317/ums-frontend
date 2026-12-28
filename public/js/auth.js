import { StorageService } from './services/StorageService.js';
import { isAndroid, isPending, vault } from './services/CredentialService.js';

const storage = new StorageService();

export const getToken = () => storage.getItem('ums_token');
export const setToken = (token) => storage.setItem('ums_token', token);
export const removeToken = () => storage.clearUserSession();
export const isAuthenticated = () => getToken() === 'local_session';
export const hasSession = () => isAuthenticated() || isPendingUmsVerification();

export const getPendingUmsVerification = () => storage.getJson('ums_pending_verification');
export const isPendingUmsVerification = () => isPending(storage);
export const requireCredentialCorrection = () => {
    if (isPending(storage)) storage.setJson('ums_pending_verification', {
        ...getPendingUmsVerification(), needsCorrection: true
    });
};

export const getSavedAccounts = () => {
    const accounts = storage.getJson('ums_saved_accounts');
    return Array.isArray(accounts) ? accounts
        .filter(entry => typeof entry?.username === 'string')
        .map(({ username, needsVerification, needsPassword }) => ({
            username, ...(needsVerification && { needsVerification: true }), ...(needsPassword && { needsPassword: true })
        })) : [];
};

export const saveAccount = (username) => {
    storage.setJson('ums_credentials', { username });
    let accounts = getSavedAccounts();
    accounts = accounts.filter(acc => acc.username !== username);
    accounts.push({ username });
    storage.setJson('ums_saved_accounts', accounts);
};

export const removeAccount = async (username) => {
    if (isAndroid()) await vault().forget({ username });
    storage.removeAccountGrades(username);
    let accounts = getSavedAccounts();
    accounts = accounts.filter(acc => acc.username !== username);
    storage.setJson('ums_saved_accounts', accounts);
};
