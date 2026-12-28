const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// Detect if running inside a packaged binary (pkg)
const isPkg = typeof process.pkg !== 'undefined';
const baseDir = isPkg ? path.dirname(process.execPath) : path.join(__dirname, '../../');
module.exports = function openDatabase(directory = baseDir) {
    const dbPath = path.join(directory, 'auth.db');
    if (process.platform !== 'win32') {
        // Protect academic caches as well as legacy files being migrated on startup.
        const fd = fs.openSync(dbPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
        try {
            fs.fchmodSync(fd, 0o600);
        } finally {
            fs.closeSync(fd);
        }
    }
    const db = new Database(dbPath, isPkg ? { nativeBinding: path.join(baseDir, 'better_sqlite3.node') } : {});

    // Legacy desktop builds stored reusable UMS passwords here. Keep academic caches.
    db.pragma('secure_delete = ON');
    db.exec('DROP TABLE IF EXISTS users');

    db.exec(`
        CREATE TABLE IF NOT EXISTS cache (
            cache_key TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            data TEXT NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS academic_years_cache (
            username TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);
    
    return db;
};
