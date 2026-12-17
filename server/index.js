const express = require('express');
const https = require('https');

const cors = require('cors');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { connectToDb, sql } = require('./db');
const { logUpdateNotification } = require('./update_logger');

const app = express();
const PORT = process.env.PORT || 5000;
const fs = require('fs');
const multer = require('multer');
const { google } = require('googleapis');
// Removed heavy unused libraries (ExcelJS/XLSX) to save memory
const logQuery = (query, params) => {
    const logPath = path.join(__dirname, 'query_debug.log');
    const logEntry = `[${new Date().toISOString()}]\nQUERY: ${query}\nPARAMS: ${JSON.stringify(params)}\n---\n`;
    fs.appendFileSync(logPath, logEntry);
};

app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

// SERVE FRONTEND STATIC FILES
const clientDistPath = path.join(__dirname, '../client/dist');
const uploadPath = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadPath)) fs.mkdirSync(uploadPath);

app.use('/uploads', express.static(uploadPath));
app.use(express.static(clientDistPath));

// Requires moved to top for startup stability

// --- GOOGLE DRIVE INTEGRATION SETUP ---
const SCOPES = ['https://www.googleapis.com/auth/drive'];

let auth;

// NEW METHOD: Personal Account OAuth Domain
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN) {
    auth = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        'http://localhost'
    );
    auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
    console.log("Drive Auth: Using Personal Account (OAuth2 Refresh Token)!");
}
// OLD METHOD: Service Account Bot (often crashes from 0 bytes quota)
else {
    let authConfig = { scopes: SCOPES };
    let hasCreds = false;

    if (process.env.GOOGLE_CREDENTIALS) {
        console.log("Drive Auth: Using GOOGLE_CREDENTIALS Env Var");
        try {
            authConfig.credentials = typeof process.env.GOOGLE_CREDENTIALS === 'string' 
                ? JSON.parse(process.env.GOOGLE_CREDENTIALS) 
                : process.env.GOOGLE_CREDENTIALS;
            hasCreds = true;
        } catch (e) { 
            console.error("Drive Auth: Failed to parse GOOGLE_CREDENTIALS JSON");
        }
    } else if (fs.existsSync('/etc/secrets/google_credentials.json')) {
        authConfig.keyFile = '/etc/secrets/google_credentials.json';
        hasCreds = true;
    } else if (fs.existsSync('/etc/secrets/google_credentials')) {
        authConfig.keyFile = '/etc/secrets/google_credentials';
        hasCreds = true;
    } else if (fs.existsSync(path.join(__dirname, 'google_credentials.json'))) {
        authConfig.keyFile = path.join(__dirname, 'google_credentials.json');
        hasCreds = true;
    }

    if (hasCreds) {
        auth = new google.auth.GoogleAuth(authConfig);
    } else {
        console.warn("Drive Auth: No credentials found! Google Drive features will fail.");
        // Fallback dummy auth to prevent startup crash, but route handlers will get errors
        auth = new google.auth.GoogleAuth({ 
            credentials: { client_email: 'missing@dummy.com', private_key: '---' }, // Dummy
            scopes: SCOPES 
        });
    }
}
const drive = google.drive({ version: 'v3', auth });
const DRIVE_FOLDER_ID = '1-5nfYudiGGsI-g7nUwgBmWXnaLvA2CrE';
// --------------------------------------

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadPath);
    },
    filename: (req, file, cb) => {
        const safeBaseName = file.originalname.replace(/[^a-z0-9.]/gi, '_');
        cb(null, `${Date.now()}-${Math.floor(Math.random() * 1000)}-${safeBaseName}`);
    }
});

// --- STARTUP STABILITY & HEALTH CHECKS ---
app.get('/api/health', (req, res) => {
    res.status(200).json({ 
        status: 'online', 
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage() 
    });
});

app.get('/api/latest-updates', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { recordset } = await pool.request().query(
            `SELECT lu.* FROM latest_updates lu 
             LEFT JOIN uploaded_files uf ON lu.file_id = uf.id 
             WHERE lu.file_id IS NULL OR uf.id IS NOT NULL 
             ORDER BY lu.created_at DESC LIMIT 10`
        );
        res.json(recordset);
    } catch (err) {
        console.error("Error fetching latest updates:", err);
        res.status(500).json({ error: "Failed to fetch updates" });
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 250 * 1024 * 1024 } // 250MB size limit
});

// File Management Routes (Hybrid Storage: Database Chunks + Google Drive Backup)
app.post('/api/files/upload', upload.array('files', 1000), async (req, res) => {
    console.log(`[STABILITY][UPLOAD] Request Received. Memory: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`);
    try {
        const { category } = req.body;
        const uploadedFiles = req.files;

        if (!uploadedFiles || uploadedFiles.length === 0) {
            return res.status(400).json({ error: 'No files provided for upload' });
        }

        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);

        let successCount = 0;
        let failDetails = [];

        for (const file of uploadedFiles) {
            try {
                const fileSizeMB = (file.size / (1024 * 1024)).toFixed(2);
                console.log(`[STABILITY][UPLOAD] Processing: ${file.originalname} (${fileSizeMB} MB)`);

                const ext = path.extname(file.originalname);
                const fileType = ext ? ext.substring(1).toLowerCase() : 'bin';
                const sanitizedOriginalName = file.originalname.replace(/[,']/g, '');

                // Check if file already exists in database for this category
                const [existing] = await pool.rawPool.query(
                    "SELECT id FROM uploaded_files WHERE category = ? AND (TRIM(LOWER(original_name)) = TRIM(LOWER(?)) OR TRIM(LOWER(original_name)) = TRIM(LOWER(?))) LIMIT 1",
                    [category || 'schedules', sanitizedOriginalName, file.originalname]
                );

                if (existing && existing.length > 0) {
                    console.log(`[STABILITY][UPLOAD] Duplicate skipped: "${file.originalname}" already exists as ID ${existing[0].id}`);
                    try { if (file.path && fs.existsSync(file.path)) fs.unlinkSync(file.path); } catch (e) { }
                    failDetails.push({ name: file.originalname, error: 'Duplicate: File already exists', isDuplicate: true });
                    continue;
                }

                // 1. Create Entry in Database
                const [metaResult] = await pool.rawPool.query(
                    "INSERT INTO uploaded_files (filename, original_name, category, file_type, size) VALUES (?, ?, ?, ?, ?)",
                    ['PENDING', sanitizedOriginalName, category || 'schedules', fileType, file.size]
                );
                const fileId = metaResult.insertId;

                // 2. Write to TiDB in 4MB chunks WITHOUT LOADING TOTAL FILE INTO RAM
                const CHUNK_SIZE = 4 * 1024 * 1024; 
                const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
                const fd = fs.openSync(file.path, 'r');
                
                console.log(`[STABILITY][UPLOAD] Committing ${totalChunks} chunks to TiDB for ID: ${fileId}...`);
                try {
                    for (let i = 0; i < totalChunks; i++) {
                        const buffer = Buffer.alloc(CHUNK_SIZE);
                        const bytesRead = fs.readSync(fd, buffer, 0, CHUNK_SIZE, i * CHUNK_SIZE);
                        const finalChunk = bytesRead < CHUNK_SIZE ? buffer.subarray(0, bytesRead) : buffer;
                        
                        await pool.rawPool.query(
                            "INSERT INTO file_chunks (file_id, chunk_index, chunk_data) VALUES (?, ?, ?)",
                            [fileId, i, finalChunk]
                        );
                    }
                } finally {
                    fs.closeSync(fd);
                }

                // 3. Drive Backup (Silent background upload)
                let driveId = 'DATABASE_ONLY';
                try {
                    const driveFile = await drive.files.create({
                        resource: { name: file.originalname, parents: [DRIVE_FOLDER_ID] },
                        media: { mimeType: file.mimetype, body: fs.createReadStream(file.path) },
                        fields: 'id',
                        supportsAllDrives: true
                    });
                    driveId = driveFile.data.id;
                    await drive.permissions.create({ fileId: driveId, resource: { role: 'reader', type: 'anyone' }, supportsAllDrives: true }).catch(() => {});
                } catch (de) { console.warn(`[STABILITY] Drive backup skipped: ${de.message}`); }

                // 4. Finalize
                await pool.rawPool.query("UPDATE uploaded_files SET filename = ? WHERE id = ?", [driveId, fileId]);
                successCount++;
                try { fs.unlinkSync(file.path); } catch (e) { }

                const categoryLabelMap = {
                    'schedules': 'Schedules & Time Tables',
                    'weekly_syllabus': 'Weekly Syllabus',
                    'averages': 'Average Files'
                };
                const categoryLabel = categoryLabelMap[category] || category || 'Schedules & Time Tables';
                await logUpdateNotification(pool, {
                    title: `New File Uploaded`,
                    description: `Admin uploaded "${sanitizedOriginalName}" under ${categoryLabel}.`,
                    category: `file_${category || 'schedules'}`,
                    targetPage: 'file_management',
                    targetQuery: null,
                    fileId: fileId
                });

            } catch (fileErr) {
                console.error(`[STABILITY][UPLOAD] FAILED: ${file.originalname}`, fileErr);
                failDetails.push({ name: file.originalname, error: fileErr.message });
                try { if (file.path && fs.existsSync(file.path)) fs.unlinkSync(file.path); } catch (e) { }
            }
        }

        res.json({
            message: `Processed ${uploadedFiles.length} files. Success: ${successCount}`,
            total: uploadedFiles.length,
            success: successCount,
            errors: failDetails,
            isSuccess: successCount > 0
        });
    } catch (err) {
        console.error('[STABILITY][FATAL] ERROR:', err);
        res.status(500).json({ error: 'System error during upload processing' });
    }
});

app.get('/api/files', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { category } = req.query;

        // Self-healing: Check if 'size' column exists
        try {
            const [columns] = await pool.rawPool.query("SHOW COLUMNS FROM uploaded_files LIKE 'size'");
            if (columns.length === 0) {
                await pool.rawPool.query("ALTER TABLE uploaded_files ADD COLUMN size BIGINT DEFAULT 0");
            }
        } catch (e) { }

        // Fetch files with a subquery to check for chunk existence
        let query = `
            SELECT f.id, f.filename, f.original_name, f.category, f.file_type, f.upload_date, f.size,
                   (SELECT COUNT(*) FROM file_chunks WHERE file_id = f.id LIMIT 1) > 0 as hasChunks
            FROM uploaded_files f
        `;
        const params = [];

        if (category) {
            query += ' WHERE f.category = ?';
            params.push(category);
        }

        query += ' ORDER BY f.upload_date DESC';

        const [rows] = await pool.rawPool.query(query, params);
        res.json(rows);
    } catch (err) {
        console.error(`[FileList] ERROR:`, err);
        res.status(500).json({ error: 'Failed to fetch files' });
    }
});

// High-Resolution File Viewer with DB Primacy
app.get(['/api/files/v/:id', '/api/files/v/:id/:name'], async (req, res) => {
    try {
        const { id } = req.params;
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);

        const [meta] = await pool.rawPool.query('SELECT filename, original_name, file_type, size FROM uploaded_files WHERE id = ?', [id]);
        if (meta.length === 0) return res.status(404).json({ error: 'File not found' });

        const file = meta[0];
        const fileExtension = (file.original_name || '').split('.').pop().toLowerCase();
        const contentType = file.file_type === 'pdf' ? 'application/pdf' :
            (['xlsx', 'xls', 'xlsb', 'xlsm'].includes(fileExtension)) ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' :
            'application/octet-stream';

        const safeFileName = encodeURIComponent(file.original_name || 'file');
        
        // 1. Try DB Streaming First
        const [chunks] = await pool.rawPool.query(
            "SELECT chunk_data FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC",
            [id]
        );

        if (chunks.length > 0) {
            console.log(`[FileView] Serving ${chunks.length} chunks from DB for ID: ${id}`);
            
            res.setHeader('Content-Type', contentType);
            if (file.size) res.setHeader('Content-Length', file.size);
            res.setHeader('Content-Disposition', `${req.query.download === 'true' ? 'attachment' : 'inline'}; filename="${safeFileName}"; filename*=UTF-8''${safeFileName}`);

            for (const chunk of chunks) {
                res.write(chunk.chunk_data);
            }
            return res.end();
        }

        // 2. Fallback to Google Drive
        const driveId = file.filename;
        if (driveId && driveId !== 'DATABASE_ONLY' && driveId !== 'PENDING') {
            try {
                const driveRes = await drive.files.get({ fileId: driveId, alt: 'media' }, { responseType: 'stream' });
                
                res.setHeader('Content-Type', contentType);
                res.setHeader('Content-Disposition', `${req.query.download === 'true' ? 'attachment' : 'inline'}; filename="${safeFileName}"; filename*=UTF-8''${safeFileName}`);
                
                return driveRes.data.pipe(res);
            } catch (driveErr) {
                console.error(`[FileView] Drive Auth Failed (invalid_grant or revoked): ${driveErr.message}`);
                // Return a structured error that the UI can catch
                return res.status(500).json({ 
                    error: 'Storage Offline', 
                    details: 'This file is only on Google Drive and the connection is currently expired. Please RE-UPLOAD this file to store it permanently in the Database.',
                    reupload_needed: true
                });
            }
        }

        res.status(404).json({ error: 'No data source available' });
    } catch (err) {
        console.error("[FileView] ERROR:", err);
        res.status(500).json({ error: 'Streaming Failed', details: err.message });
    }
});

// Legacy route for compatibility
app.get('/api/files/view/:id', async (req, res) => {
    // Redirect to the new cleaner route
    const { id } = req.params;
    const year = req.query.academicYear || '2026';
    res.redirect(`/api/files/v/${id}/view?academicYear=${year}`);
});

app.get('/api/files/e/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        
        // Try DB first
        const [chunks] = await pool.rawPool.query("SELECT chunk_data FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC", [id]);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'inline; filename="preview.xlsx"');

        if (chunks.length > 0) {
            for (const chunk of chunks) res.write(chunk.chunk_data);
            return res.end();
        }

        const [meta] = await pool.rawPool.query('SELECT filename FROM uploaded_files WHERE id = ?', [id]);
        if (meta.length === 0) return res.status(404).send('No file');
        
        const driveId = meta[0].filename;
        const driveRes = await drive.files.get({ fileId: driveId, alt: 'media' }, { responseType: 'stream' });
        driveRes.data.pipe(res);
    } catch (err) {
        res.status(500).send('Error');
    }
});

app.post('/api/files/sanitize-vault', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        
        // Ensure 'size' column exists (Self-healing schema)
        try {
            await pool.rawPool.query("ALTER TABLE uploaded_files ADD COLUMN size BIGINT DEFAULT 0");
            console.log(`[SchemaUpdate][${year}] Added 'size' column to uploaded_files.`);
        } catch (err) {
            // Probably already exists
        }

        // Find all files with problematic characters
        const [files] = await pool.rawPool.query("SELECT id, original_name FROM uploaded_files WHERE original_name LIKE '%,%' OR original_name LIKE \"%'%\"");
        
        for (const f of files) {
            const clean = f.original_name.replace(/[,']/g, '');
            await pool.rawPool.query("UPDATE uploaded_files SET original_name = ? WHERE id = ?", [clean, f.id]);
        }
        
        // Populate missing sizes from Google Drive efficiently (Limit to 50 at a time to prevent timeout)
        const [sizeFiles] = await pool.rawPool.query("SELECT id, filename FROM uploaded_files WHERE size = 0 OR size IS NULL LIMIT 100");
        let sizeUpdated = 0;
        for (const sf of sizeFiles) {
            try {
                // Fetch only the size field explicitly
                const driveMeta = await drive.files.get({ 
                    fileId: sf.filename, 
                    fields: 'size',
                    supportsAllDrives: true 
                });
                const s = parseInt(driveMeta.data.size || 0);
                if (s > 0) {
                    await pool.rawPool.query("UPDATE uploaded_files SET size = ? WHERE id = ?", [s, sf.id]);
                    sizeUpdated++;
                }
            } catch (e) {
                // Silently skip broken files to ensure overall progress
            }
        }
        
        res.json({ success: true, count: files.length, sizesSynced: sizeUpdated });
    } catch (err) {
        console.error(`[SanitizeVault][${req.query.academicYear}] ERROR:`, err);
        res.status(500).json({ error: 'Failed to sanitize vault' });
    }
});

// Legacy Excel Preview Endpoints Removed in favor of High-Fidelity Office View

app.post('/api/files/bulk-delete', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { ids } = req.body;

        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ error: 'No file IDs provided' });
        }

        // 1. Get drive file IDs
        const [meta] = await pool.rawPool.query('SELECT id, filename FROM uploaded_files WHERE id IN (?)', [ids]);
        for (const file of meta) {
            if (file.filename && file.filename !== 'PENDING' && file.filename !== 'DATABASE_ONLY') {
                try {
                    await drive.files.delete({ fileId: file.filename });
                    console.log(`[BulkDriveDelete] Deleted file ${file.filename} from Drive.`);
                } catch (driveErr) {
                    console.error(`[BulkDriveDelete] Failed to delete file ${file.filename} from Drive:`, driveErr.message);
                }
            }
        }

        // 2. Clean up chunks, latest_updates, and uploaded_files in bulk
        await pool.rawPool.query('DELETE FROM file_chunks WHERE file_id IN (?)', [ids]);
        await pool.rawPool.query('DELETE FROM latest_updates WHERE file_id IN (?)', [ids]);
        await pool.rawPool.query('DELETE FROM uploaded_files WHERE id IN (?)', [ids]);

        res.json({ success: true, count: ids.length, message: `Successfully deleted ${ids.length} files` });
    } catch (err) {
        console.error(`[BulkFileDelete][${req.query.academicYear}] ERROR:`, err);
        res.status(500).json({ error: 'Failed to delete files' });
    }
});

app.delete('/api/files/:id', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { id } = req.params;

        // 1. Get the drive file ID
        const [meta] = await pool.rawPool.query('SELECT filename FROM uploaded_files WHERE id = ?', [id]);
        if (meta.length > 0) {
            const driveId = meta[0].filename;
            try {
                // Delete from Google Drive
                await drive.files.delete({ fileId: driveId });
                console.log(`[DriveDelete] Deleted file ${driveId} from Drive.`);
            } catch (driveErr) {
                console.error(`[DriveDelete] Failed to delete file ${driveId} from Drive. It might have already been removed.`, driveErr.message);
            }
        }

        // 2. Clean up old TiDB chunks (if there are any left from before the Drive integration)
        await pool.rawPool.query('DELETE FROM file_chunks WHERE file_id = ?', [id]);

        // 3. Delete associated notification updates from latest_updates
        await pool.rawPool.query('DELETE FROM latest_updates WHERE file_id = ?', [id]);

        // 4. Delete metadata mapping in DB
        await pool.rawPool.query('DELETE FROM uploaded_files WHERE id = ?', [id]);
        
        res.json({ message: 'File deleted successfully from Drive and Database' });
    } catch (err) {
        console.error(`[FileDelete][${req.query.academicYear}] ERROR:`, err);
        res.status(500).json({ error: 'Failed to delete file' });
    }
});

// Simple In-Memory Cache
const cache = {
    store: new Map(),
    get(key) {
        const item = this.store.get(key);
        if (!item) return null;
        if (Date.now() > item.expiry) {
            this.store.delete(key);
            return null;
        }
        return item.data;
    },
    set(key, data, ttlSeconds = 600) { // Default 10 mins
        this.store.set(key, {
            data,
            expiry: Date.now() + (ttlSeconds * 1000)
        });
    }
};

// Request logging middleware
app.use((req, res, next) => {
    const logLine = `[${new Date().toISOString()}] ${req.method} ${req.url}\n`;
    fs.appendFileSync(path.join(__dirname, 'access.log'), logLine);
    console.log(`[${new Date().toISOString()}] Incoming ${req.method} request to ${req.url}`);
    next();
});



// Helper to build WHERE clause
const buildWhereClause = (req, options = {}) => {
    const params = req.body && Object.keys(req.body).length > 0 ? { ...req.query, ...req.body } : req.query;
    const { campus, stream, test, testType, topAll, studentSearch, quickSearch } = params;
    let clauses = [];

    const addClause = (field, value) => {
        if (!value || value === 'All' || value === '__ALL__') return;
        const valArray = Array.isArray(value) ? value : [value];

        // --- STREAM GROUPING LOGIC ---
        let selection = [...valArray];
        if (field === 'Stream') {
            const groups = {
                'JR ELITE': ['JR ELITE', 'JR ELITE & AIIMS', 'JR_ELITE', 'JR_ELITE_SET_01'],
                'JR_ELITE': ['JR ELITE', 'JR ELITE & AIIMS', 'JR_ELITE', 'JR_ELITE_SET_01'],
                'JR AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS', 'JR_AIIMS'],
                'JR_AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS', 'JR_AIIMS'],
                'SR ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02', 'SR-ELITE', 'SR ELITE-SET-01', 'SR ELITE-SET-02', 'SR_ELITE'],
                'SR_ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02', 'SR-ELITE', 'SR ELITE-SET-01', 'SR ELITE-SET-02', 'SR_ELITE']
            };
            valArray.forEach(v => {
                if (!v) return;
                const rawV = v.toString().trim().toUpperCase();
                const spaceV = rawV.replace(/_/g, ' ').replace(/-/g, ' ');
                const underscoreV = rawV.replace(/ /g, '_').replace(/-/g, '_');

                let matched = false;
                [rawV, spaceV, underscoreV].forEach(key => {
                    if (groups[key]) {
                        selection = [...new Set([...selection, ...groups[key]])];
                        matched = true;
                    }
                });
            });
        }

        const cleanValues = selection
            .map(v => v ? v.toString().trim().toUpperCase() : '')
            .filter(v => v !== '' && v !== '__ALL__')
            .map(v => v.replace(/'/g, "''"));
        if (cleanValues.length === 0) return;
        const list = cleanValues.map(v => `'${v}'`).join(',');
        clauses.push(`UPPER(TRIM(${field})) IN (${list})`);
    };

    const effectiveCampus = (campus && (Array.isArray(campus) ? campus.length > 0 : String(campus).trim() !== ''))
        ? campus
        : (params._allowedCampuses || []);

    if (!options.ignoreCampus) addClause('CAMPUS_NAME', effectiveCampus);
    if (!options.ignoreStream) addClause('Stream', stream);
    if (!options.ignoreTest) addClause('Test', test);
    if (!options.ignoreTestType) addClause('Test_Type', testType);
    if (!options.ignoreTopAll) addClause('Top_ALL', topAll);

    // If specific student IDs are selected, use them exclusively
    if (!options.ignoreStudent) {
        const sSearch = Array.isArray(studentSearch) ? studentSearch : (studentSearch ? [studentSearch] : []);
        const cleanIds = sSearch
            .filter(id => id && id !== 'null' && id !== 'undefined')
            .map(id => id.toString().trim().toUpperCase().replace(/'/g, "''"))
            .filter(v => v !== '' && v !== '__ALL__' && v !== 'SELECT_ALL');

        if (cleanIds.length > 0) {
            const list = cleanIds.map(v => `'${v}'`).join(',');
            clauses.push(`STUD_ID IN (${list})`);
        } else if (quickSearch && typeof quickSearch === 'string' && quickSearch.trim() !== '') {
            // Only use quickSearch LIKE if no specific student is selected
            const safeSearch = quickSearch.trim().replace(/'/g, "''").toUpperCase();
            clauses.push(`(UPPER(NAME_OF_THE_STUDENT) LIKE '%${safeSearch}%' OR STUD_ID LIKE '%${safeSearch}%')`);
        }
    }

    if (req.query.category) {
        const cat = req.query.category;
        if (cat === 'cat1') clauses.push("CAST(Tot_720 AS FLOAT) >= 710");
        else if (cat === 'cat2') clauses.push("CAST(Tot_720 AS FLOAT) >= 700");
        else if (cat === 'cat3') clauses.push("CAST(Tot_720 AS FLOAT) >= 685");
        else if (cat === 'cat4') clauses.push("CAST(Tot_720 AS FLOAT) >= 655");
        else if (cat === 'cat5') clauses.push("CAST(Tot_720 AS FLOAT) >= 640");
        else if (cat === 'cat6') clauses.push("CAST(Tot_720 AS FLOAT) >= 595");
        else if (cat === 'cat7') clauses.push("CAST(Tot_720 AS FLOAT) >= 570");
        else if (cat === 'cat8') clauses.push("CAST(Tot_720 AS FLOAT) >= 550");
        else if (cat === 'cat9') clauses.push("CAST(Tot_720 AS FLOAT) >= 530");
        else if (cat === 'cat10') clauses.push("CAST(Tot_720 AS FLOAT) >= 490");
        else if (cat === 'cat11') clauses.push("CAST(Tot_720 AS FLOAT) >= 450");
        else if (cat === 'cat12') clauses.push("CAST(Tot_720 AS FLOAT) >= 490 AND CAST(Tot_720 AS FLOAT) < 530");
        else if (cat === 'cat13') clauses.push("CAST(Tot_720 AS FLOAT) >= 450 AND CAST(Tot_720 AS FLOAT) < 490");
        else if (cat === 'cat14') clauses.push("CAST(Tot_720 AS FLOAT) >= 400 AND CAST(Tot_720 AS FLOAT) < 450");
        else if (cat === 'cat15') clauses.push("CAST(Tot_720 AS FLOAT) >= 350 AND CAST(Tot_720 AS FLOAT) < 400");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return where;
};

// Master fallback campuses list to ensure full availability
const MASTER_CAMPUSES = [
    "BALLARI BOYS",
    "BALLARI GIRLS",
    "BANASWADI",
    "BANNERGHATTA ROAD",
    "BASAVESWARA NAGAR COACHING CENTER",
    "BELAGAVI",
    "BELAGAVI COACHING CENTER",
    "BELLANDUR",
    "BHAGATHSINGH NAGAR",
    "DAVANAGERE",
    "DAVANAGERE 2",
    "DR BS RAO VIDYASOUDHA MYSORE",
    "DUNLOP",
    "ECITY NEET BOYS",
    "ELECTRONIC CITY",
    "ELECTRONIC CITY DS",
    "ELECTRONIC CITY INTERNATIONAL",
    "HEBBAL",
    "HEGDENAGAR",
    "HORAMAVU",
    "HSR LAYOUT BANGALORE",
    "HUBLI",
    "HUBLI 2",
    "J P NAGAR",
    "JAYA NAGAR COACHING CENTER",
    "KAGGADASAPURA",
    "KAGGADASPURA",
    "KALYAN NAGAR",
    "KALYAN NAGAR COACHING CENTER",
    "KANAKAPURA ROAD",
    "KOLAR",
    "KORAMANGALA",
    "KR PURAM",
    "KUDLU",
    "KUDLU 2",
    "MAGADI ROAD",
    "MAHALAKSHMI LAYOUT",
    "MANDYA",
    "MANGALORE",
    "MANGALURU",
    "MARTHAHALLI",
    "MARTHAHALLI C-120",
    "MYSORE",
    "NAGARBHAVI",
    "PEENYA DASARAHALLI",
    "RAJAJI NAGAR",
    "RAJAJINAGAR",
    "RAM MURTHY NAGAR 3",
    "SAHAKARA NAGAR",
    "SARJAPURA",
    "SESHADRIPURAM",
    "SHIMOGA",
    "SHIVAMOGGA",
    "SR SECONDARY KARUR",
    "TUMKUR",
    "TUMKUR 3",
    "UDUPI",
    "ULLAL",
    "UTTARAHALLI",
    "VARTHUR",
    "VIDYARANYAPURA",
    "WHITEFIELD",
    "YELAHANKA",
    "YELLAHANKA",
    "YESHWANTHPUR"
];

// Get All Available Campuses across all years and tables
app.get('/api/campuses', async (req, res) => {
    try {
        const cached = cache.get('all_campuses_list');
        if (cached) {
            return res.json({ campuses: cached });
        }

        const campusSet = new Set(MASTER_CAMPUSES);
        for (const yr of ['2025', '2026']) {
            try {
                const pool = await connectToDb(yr);
                const qRes = await pool.request().query("SELECT DISTINCT TRIM(CAMPUS_NAME) as CAMPUS_NAME FROM MEDICAL_RESULT WHERE CAMPUS_NAME IS NOT NULL AND CAMPUS_NAME != ''");
                (qRes.recordset || []).forEach(r => {
                    if (r.CAMPUS_NAME) campusSet.add(r.CAMPUS_NAME.trim().toUpperCase());
                });
            } catch (err) {
                console.warn(`[Campuses] Could not fetch DB campuses for ${yr}:`, err.message);
            }
        }

        const sorted = Array.from(campusSet).sort((a, b) => a.localeCompare(b));
        cache.set('all_campuses_list', sorted, 3600); // 1 hour cache
        return res.json({ campuses: sorted });
    } catch (err) {
        console.error('[Campuses] Error:', err);
        return res.json({ campuses: MASTER_CAMPUSES.sort() });
    }
});

// Get Filter Options
app.get('/api/filters', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { campus, stream, testType, test } = req.query;
        console.log(`[Filters][${year}] Request: campus=${campus}, stream=${stream}, testType=${testType}, test=${test}`);

        const buildOptionClause = (column, values) => {
            if (!values || values === 'All' || values === '__ALL__') return null;
            const valArray = Array.isArray(values) ? values : [values];

            // --- STREAM GROUPING LOGIC ---
            let selection = [...valArray];
            if (column === 'Stream') {
                const groups = {
                    'JR ELITE': ['JR ELITE', 'JR ELITE & AIIMS'],
                    'JR AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS'],
                    'SR ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02', 'SR-ELITE', 'SR ELITE-SET-01', 'SR ELITE-SET-02']
                };
                valArray.forEach(v => {
                    const upperV = v ? v.toString().trim().toUpperCase().replace(/-/g, '_') : '';
                    if (groups[upperV]) {
                        selection = [...new Set([...selection, ...groups[upperV]])];
                    }
                });
            }

            const cleanValues = selection
                .map(v => v ? v.toString().trim().toUpperCase() : '')
                .filter(v => v !== '' && v !== '__ALL__')
                .map(v => v.replace(/'/g, "''"));

            if (cleanValues.length === 0) return null;
            const list = cleanValues.map(v => `'${v}'`).join(',');
            return `UPPER(TRIM(${column})) IN (${list})`;
        };

        const campusClause = buildOptionClause('CAMPUS_NAME', campus);
        const streamClause = buildOptionClause('Stream', stream);
        const testTypeClause = buildOptionClause('Test_Type', testType);
        const testClause = buildOptionClause('Test', test);

        const campusesQuery = 'SELECT DISTINCT TRIM(CAMPUS_NAME) as CAMPUS_NAME FROM MEDICAL_RESULT WHERE CAMPUS_NAME IS NOT NULL AND CAMPUS_NAME != \'\' ORDER BY CAMPUS_NAME';

        const sWhere = campusClause ? `WHERE ${campusClause}` : 'WHERE 1=1';
        const streamsQuery = `SELECT DISTINCT TRIM(Stream) as Stream FROM MEDICAL_RESULT ${sWhere} AND Stream IS NOT NULL AND Stream != '' ORDER BY Stream`;

        let ttClauses = [];
        if (campusClause) ttClauses.push(campusClause);
        if (streamClause) ttClauses.push(streamClause);
        const ttWhere = ttClauses.length > 0 ? `WHERE ${ttClauses.join(' AND ')}` : 'WHERE 1=1';
        const testTypesQuery = `SELECT DISTINCT TRIM(Test_Type) as Test_Type FROM MEDICAL_RESULT ${ttWhere} AND Test_Type IS NOT NULL AND Test_Type != '' ORDER BY Test_Type`;

        let tClauses = [...ttClauses];
        if (testTypeClause) tClauses.push(testTypeClause);
        const tWhere = tClauses.length > 0 ? `WHERE ${tClauses.join(' AND ')}` : 'WHERE 1=1';
        const testsQuery = `SELECT DISTINCT TRIM(Test) as Test FROM MEDICAL_RESULT ${tWhere} AND Test IS NOT NULL AND Test != '' ORDER BY Test`;

        let topClauses = [...tClauses];
        if (testClause) topClauses.push(testClause);
        const topWhere = topClauses.length > 0 ? `WHERE ${topClauses.join(' AND ')}` : 'WHERE 1=1';
        const topQuery = `SELECT DISTINCT TRIM(Top_ALL) as Top_ALL FROM MEDICAL_RESULT ${topWhere} AND Top_ALL IS NOT NULL AND Top_ALL != '' ORDER BY Top_ALL`;

        console.log(`[Filters] Streams Query: ${streamsQuery}`);
        console.log(`[Filters] TestTypes Query: ${testTypesQuery}`);
        console.log(`[Filters] Tests Query: ${testsQuery}`);
        console.log(`[Filters] Top_ALL Query: ${topQuery}`);

        const cacheKey = `filters_${year}_${JSON.stringify(req.query)}`;
        const cachedData = cache.get(cacheKey);
        if (cachedData) {
            console.log(`[Filters][${year}] Cache Hit`);
            return res.json(cachedData);
        }

        const start = Date.now();
        console.log("[Filters] Executing DB Queries...");
        const [campusesRes, streamsRes, testTypesRes, testsRes, topRes] = await Promise.all([
            pool.request().query(campusesQuery),
            pool.request().query(streamsQuery),
            pool.request().query(testTypesQuery),
            pool.request().query(testsQuery),
            pool.request().query(topQuery)
        ]);

        // SMART PRUNING: Data in DB can be messy (e.g. SR streams sometimes have JR top categories).
        // If user has filtered by Stream, we prune the Top_ALL results to match the level.
        let prunedTopAll = (topRes.recordset || []).map(r => r.Top_ALL).filter(Boolean);

        const streamStr = JSON.stringify(stream || '').toUpperCase();
        if (streamStr.includes('SR') || streamStr.includes('SENIOR')) {
            prunedTopAll = prunedTopAll.filter(t => !t.toUpperCase().includes('JR ') && !t.toUpperCase().includes('JUNIOR'));
        } else if (streamStr.includes('JR') || streamStr.includes('JUNIOR')) {
            prunedTopAll = prunedTopAll.filter(t => !t.toUpperCase().includes('SR ') && !t.toUpperCase().includes('SENIOR'));
        }

        const responseData = {
            campuses: (campusesRes.recordset || []).map(r => r.CAMPUS_NAME).filter(Boolean),
            streams: (streamsRes.recordset || []).map(r => r.Stream).filter(Boolean),
            testTypes: (testTypesRes.recordset || []).map(r => r.Test_Type).filter(Boolean),
            tests: (testsRes.recordset || []).map(r => r.Test).filter(Boolean),
            topAll: [...new Set(prunedTopAll)]
        };

        console.log(`[Filters] Success (${Date.now() - start}ms): ${responseData.campuses.length} campuses, ${responseData.topAll.length} topAll options`);

        // Cache for only 10 seconds to allow quick updates during data upload
        cache.set(cacheKey, responseData, 10);
        res.json(responseData);
    } catch (err) {
        console.error("[Filters] CRITICAL ERROR:", err);
        res.status(500).json({ error: "Server Error", details: err.message });
    }
});

// Health Check
app.get('/api/health', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        await pool.request().query('SELECT 1');
        res.json({ status: 'ok', message: `Database (${year}) connected` });
    } catch (err) {
        res.status(500).json({ status: 'error', message: err.message });
    }
});

// Test Route
app.get('/', (req, res) => {
    res.send('Student Analysis API is running');
});

// Get All Students with Name, ID, Total Marks, and Rank
app.get('/api/students', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        console.log(`Attempting to connect to DB (${year}) for /api/students...`);
        const pool = await connectToDb(year);
        console.log("Connected. Querying MEDICAL_RESULT...");

        const whereClause = buildWhereClause(req);
        console.log(`[students] Generated WHERE clause: "${whereClause}"`);
        // We will select Top 100 to avoid overwhelming the frontend if DB is huge
        const result = await pool.request().query(`
            SELECT 
                STUD_ID as id, 
                NAME_OF_THE_STUDENT as name, 
                Tot_720 as score, 
                Physics as physics,
                Chemistry as chemistry,
                Botany as botany,
                Zoology as zoology,
                CAMPUS_NAME as grade
            FROM MEDICAL_RESULT 
            ${whereClause}
            ORDER BY Tot_720 DESC
            LIMIT 100
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error(err);
        res.status(500).send(err.message);
    }
});

// Get Top 10 Students
app.get('/api/top10', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const whereClause = buildWhereClause(req);
        console.log(`[top10][${year}] Generated WHERE clause: "${whereClause}"`);

        const result = await pool.request().query(`
            SELECT 
                NAME_OF_THE_STUDENT as name, 
                Tot_720 as score 
            FROM MEDICAL_RESULT 
            ${whereClause}
            ORDER BY Tot_720 DESC
            LIMIT 10
        `);
        res.json(result.recordset);
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Get Performance Stats
app.get('/api/performance', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const whereClause = buildWhereClause(req);
        console.log(`[Performance][${year}] Generated WHERE clause: "${whereClause}"`);

        // Calculate Pass/Fail (Assuming 50% of 720 which is 360 is pass, or generic 50%)
        // Let's assume total mark is 720 for NEET.
        console.log("[Performance] Running Pass/Fail/Avg Query...");
        const passFailResult = await pool.request().query(`
            SELECT 
                SUM(CASE WHEN Tot_720 >= 360 THEN 1 ELSE 0 END) as passed,
                SUM(CASE WHEN Tot_720 < 360 THEN 1 ELSE 0 END) as failed,
                AVG(Tot_720) as average
            FROM MEDICAL_RESULT
            ${whereClause}
        `);
        console.log("[Performance] Pass/Fail Query Done.");

        // Class Performance (Average by Campus)
        const campusResult = await pool.request().query(`
            SELECT CAMPUS_NAME as label, AVG(Tot_720) as value
            FROM MEDICAL_RESULT
            ${whereClause}
            GROUP BY CAMPUS_NAME
            ORDER BY value DESC
            LIMIT 5
        `);

        res.json({
            pass: passFailResult.recordset[0].passed || 0,
            fail: passFailResult.recordset[0].failed || 0,
            average: passFailResult.recordset[0].average || 0,
            campusPerformance: campusResult.recordset
        });
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Normalize date strings (DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY, YYYY-MM-DD) into canonical YYYY-MM-DD for deduplication & sorting
const normalizeHistoryDateKey = (dateStr) => {
    if (!dateStr) return '';
    const trimmed = String(dateStr).trim();
    const dmy = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
    if (dmy) {
        const day = dmy[1].padStart(2, '0');
        const month = dmy[2].padStart(2, '0');
        let year = dmy[3];
        if (year.length === 2) year = '20' + year;
        return `${year}-${month}-${day}`;
    }
    const ymd = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (ymd) {
        return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
    }
    return trimmed;
};

// Get Student History (Average Report)
app.all('/api/history', async (req, res) => {
    try {
        const params = req.body && Object.keys(req.body).length > 0 ? { ...req.query, ...req.body } : req.query;
        const year = params.academicYear || '2026';
        const pool = await connectToDb(year);
        const { id, name, campus, includeExams } = params; // Search params

        let whereClause = '';
        if (id) whereClause = `WHERE STUD_ID = ${id}`;
        else if (name) whereClause = `WHERE NAME_OF_THE_STUDENT = '${name}'`;

        // If we have filters, apply them too
        const baseWhere = buildWhereClause(req, { ignoreTest: false, ignoreTestType: false });
        if (baseWhere && !whereClause) whereClause = baseWhere;
        else if (baseWhere && whereClause) whereClause += ` AND ` + baseWhere.replace('WHERE ', '');

        // If specific ID not provided, default to top 1 student history to show something
        if (!whereClause) {
            const top = await pool.request().query('SELECT STUD_ID FROM MEDICAL_RESULT ORDER BY Tot_720 DESC LIMIT 1');
            if (top.recordset.length > 0) whereClause = `WHERE STUD_ID = ${top.recordset[0].STUD_ID}`;
        }
        console.log(`[history] Generated WHERE clause: "${whereClause}"`);

        const query = `
            SELECT 
                Test, 
                DATE, 
                Tot_720, 
                AIR,
                Botany, 
                Zoology, 
                Physics, 
                Chemistry,
                NAME_OF_THE_STUDENT,
                CAMPUS_NAME,
                Stream,
                STUD_ID
            FROM MEDICAL_RESULT 
            ${whereClause}
            ORDER BY STR_TO_DATE(REPLACE(DATE, '/', '-'), '%d-%m-%Y') ASC
        `;

        logQuery(query, req.query);
        const result = await pool.request().query(query);

        // Deduplicate history (student results) by Student + Test + Canonical Date
        // Preserves tests that share the same Test name on different dates (e.g. WT-14 on 30/11/2026 & 07/12/2026)
        const historyMap = new Map();
        result.recordset.forEach(row => {
            const sid = row.STUD_ID ? row.STUD_ID.toString().trim() : 'Unknown';
            const testKey = row.Test ? row.Test.trim().toUpperCase() : 'UNKNOWN';
            const dateKey = normalizeHistoryDateKey(row.DATE);
            const compositeKey = `${sid}|||${testKey}|||${dateKey}`;

            // If duplicate for SAME student, SAME test, and SAME canonical date, prefer 4-digit year dates if available
            if (!historyMap.has(compositeKey) || (row.DATE && row.DATE.length > (historyMap.get(compositeKey).DATE?.length || 0))) {
                historyMap.set(compositeKey, row);
            }
        });
        const deduplicatedHistory = Array.from(historyMap.values()).sort((a, b) => {
            const da = normalizeHistoryDateKey(a.DATE);
            const db = normalizeHistoryDateKey(b.DATE);
            if (da !== db) return da.localeCompare(db);
            return String(a.Test || '').localeCompare(String(b.Test || ''));
        });

        if (includeExams === 'true') {
            // Fetch all exams for this context (Campus, Stream, etc.) without student filter
            // This is for progress reports that want to show AB for missing exams
            const examsWhere = buildWhereClause(req, {
                ignoreStudent: true,
                ignoreTest: true // We want ALL tests for this stream
            });
            const examsQuery = `
                SELECT Test, DATE, MAX(Custom_Heading) as Custom_Heading
                FROM MEDICAL_RESULT
                ${examsWhere}
                GROUP BY Test, DATE
                ORDER BY STR_TO_DATE(REPLACE(DATE, '/', '-'), '%d-%m-%Y') ASC
            `;
            const examsResult = await pool.request().query(examsQuery);

            // Deduplicate exams list by Test + Canonical Date so distinct dates with same Test name are preserved
            const examMap = new Map();
            examsResult.recordset.forEach(exam => {
                if (!exam.Test || !exam.Test.trim()) return;
                const testKey = exam.Test.trim().toUpperCase();
                const dateKey = normalizeHistoryDateKey(exam.DATE);
                const compositeKey = `${testKey}|||${dateKey}`;
                if (!examMap.has(compositeKey) || (exam.DATE && exam.DATE.length > (examMap.get(compositeKey).DATE?.length || 0))) {
                    examMap.set(compositeKey, exam);
                }
            });
            const deduplicatedExams = Array.from(examMap.values()).sort((a, b) => {
                const da = normalizeHistoryDateKey(a.DATE);
                const db = normalizeHistoryDateKey(b.DATE);
                if (da !== db) return da.localeCompare(db);
                return String(a.Test || '').localeCompare(String(b.Test || ''));
            });

            return res.json({
                history: deduplicatedHistory,
                allExams: deduplicatedExams
            });
        }

        res.json(deduplicatedHistory);
    } catch (err) {
        console.error(err);
        res.status(500).send(err.message);
    }
});

// New endpoint: fetch student list based on current filters (cascading)
app.get('/api/studentsByCampus', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        // Allow filters to apply (especially Campus for security context)
        // If frontend sends specific filters (like restricted campus), we must respect them.
        const where = buildWhereClause(req);
        console.log(`[studentsByCampus] Generated WHERE: "${where}"`);
        console.log(`[studentsByCampus] Global Search - Generated WHERE: "${where}"`);

        let orderClause = 'ORDER BY name';
        if (req.query.quickSearch && typeof req.query.quickSearch === 'string' && req.query.quickSearch.trim() !== '') {
            const safeSearch = req.query.quickSearch.trim().replace(/'/g, "''").toUpperCase();
            orderClause = `ORDER BY CASE WHEN UPPER(MAX(NAME_OF_THE_STUDENT)) LIKE '${safeSearch}%' THEN 0 ELSE 1 END, name`;
        }

        const query = `
        SELECT
        TRIM(STUD_ID) as id,
            MAX(TRIM(NAME_OF_THE_STUDENT)) as name,
            MAX(TRIM(CAMPUS_NAME)) as campus,
            GROUP_CONCAT(DISTINCT TRIM(Stream)) as streams
            FROM MEDICAL_RESULT 
            ${where} 
            GROUP BY STUD_ID
            ${orderClause}
            LIMIT 10000`;

        const students = await pool.request().query(query);
        console.log(`[studentsByCampus] Found ${students.recordset.length} students.First result: `, students.recordset[0]);

        logQuery(query, req.query);
        // cache.set(cacheKey, students.recordset, 30); // Disabled for debug
        res.json(students.recordset);
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Endpoint for Table 1: Statistics of current selected exam(s)
app.get('/api/exam-stats', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const cacheKey = `exam_stats_${year}_${JSON.stringify(req.query)} `;
        const cached = cache.get(cacheKey);
        if (cached) {
            console.log(`[Exam Stats][${year}] Cache Hit`);
            return res.json(cached);
        }

        let where = buildWhereClause(req);
        // Filter out empty/invalid metadata rows
        const isValid = "Test IS NOT NULL AND Test != '' AND DATE IS NOT NULL AND DATE != ''";
        if (where) {
            where += ` AND ${isValid} `;
        } else {
            where = `WHERE ${isValid} `;
        }

        const query = `
        SELECT
        DATE,
            Test,
            MAX(Custom_Heading) as Custom_Heading,
            COUNT(STUD_ID) as Attn,
            MAX(CAST(Tot_720 AS FLOAT)) as Max_T,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 710 THEN 1 ELSE 0 END) as T_710,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 700 THEN 1 ELSE 0 END) as T_700,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 685 THEN 1 ELSE 0 END) as T_685,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 655 THEN 1 ELSE 0 END) as T_655,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 640 THEN 1 ELSE 0 END) as T_640,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 600 THEN 1 ELSE 0 END) as T_600,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 595 THEN 1 ELSE 0 END) as T_595,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 570 THEN 1 ELSE 0 END) as T_570,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 550 THEN 1 ELSE 0 END) as T_550,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 530 THEN 1 ELSE 0 END) as T_530,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 490 THEN 1 ELSE 0 END) as T_490,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 480 THEN 1 ELSE 0 END) as T_480,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 450 THEN 1 ELSE 0 END) as T_450,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 400 THEN 1 ELSE 0 END) as T_400,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 370 THEN 1 ELSE 0 END) as T_370,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 350 THEN 1 ELSE 0 END) as T_350,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 300 THEN 1 ELSE 0 END) as T_300,
            SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 200 THEN 1 ELSE 0 END) as T_200,
            MAX(CAST(Botany AS FLOAT)) as Max_B,
            SUM(CASE WHEN CAST(Botany AS FLOAT) > 160 THEN 1 ELSE 0 END) as B_160,
            MAX(CAST(Zoology AS FLOAT)) as Max_Z,
            SUM(CASE WHEN CAST(Zoology AS FLOAT) > 160 THEN 1 ELSE 0 END) as Z_160,
            MAX(CAST(Physics AS FLOAT)) as Max_P,
            SUM(CASE WHEN CAST(Physics AS FLOAT) > 120 THEN 1 ELSE 0 END) as P_120,
            SUM(CASE WHEN CAST(Physics AS FLOAT) > 100 THEN 1 ELSE 0 END) as P_100,
            MAX(CAST(Chemistry AS FLOAT)) as Max_C,
            SUM(CASE WHEN CAST(Chemistry AS FLOAT) > 130 THEN 1 ELSE 0 END) as C_130,
            SUM(CASE WHEN CAST(Chemistry AS FLOAT) > 100 THEN 1 ELSE 0 END) as C_100
            FROM MEDICAL_RESULT
            ${where}
            GROUP BY Test, DATE
            ORDER BY STR_TO_DATE(REPLACE(DATE, '/', '-'), '%d-%m-%Y') DESC
        `;

        logQuery(query, req.query);
        const result = await pool.request().query(query);
        cache.set(cacheKey, result.recordset, 60); // Cache for 1 minute
        res.json(result.recordset);
    } catch (err) {
        console.error(err);
        res.status(500).send(err.message);
    }
});

// Endpoint for Table 2: Student marks of selected exam(s) with Averaging
app.get('/api/analysis-report', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const cacheKey = `analysis_report_${year}_${JSON.stringify(req.query)} `;
        const cached = cache.get(cacheKey);
        if (cached) {
            console.log(`[Analysis Report][${year}] Cache Hit`);
            return res.json(cached);
        }

        const where = buildWhereClause(req);

        // 1. Get Student Data
        const studentQuery = `
        SELECT
        STUD_ID,
            MAX(NAME_OF_THE_STUDENT) as name,
            MAX(CAMPUS_NAME) as campus,
            MAX(Stream) as stream,
            AVG(CAST(Tot_720 as FLOAT)) as tot,
            AVG(CAST(AIR as FLOAT)) as air,
            AVG(CAST(Botany as FLOAT)) as bot,
            AVG(CAST(B_Rank as FLOAT)) as b_rank,
            AVG(CAST(Zoology as FLOAT)) as zoo,
            AVG(CAST(Z_Rank as FLOAT)) as z_rank,
            AVG(CAST(Physics as FLOAT)) as phy,
            AVG(CAST(P_Rank as FLOAT)) as p_rank,
            AVG(CAST(Chemistry as FLOAT)) as che,
            AVG(CAST(C_Rank as FLOAT)) as c_rank,
            COUNT(Test) as t_app
            FROM MEDICAL_RESULT
            ${where}
            GROUP BY STUD_ID
            ORDER BY tot DESC
            LIMIT 1000
            `;

        // 2. Get Metadata (Test Names, Dates, Total Count)
        const metaQuery = `
            SELECT Test, DATE, MAX(Custom_Heading) as Custom_Heading 
            FROM MEDICAL_RESULT
            ${where}
            GROUP BY Test, DATE
            ORDER BY STR_TO_DATE(REPLACE(DATE, '/', '-'), '%d-%m-%Y') ASC
            `;

        logQuery(studentQuery, req.query);
        const [studentRes, metaRes] = await Promise.all([
            pool.request().query(studentQuery),
            pool.request().query(metaQuery)
        ]);

        const responseData = {
            students: studentRes.recordset,
            exams: metaRes.recordset,
            t_cnt: metaRes.recordset.length
        };

        cache.set(cacheKey, responseData, 60); // Cache for 1 minute
        res.json(responseData);
    } catch (err) {
        console.error(err);
        res.status(500).send(err.message);
    }
});

// Get TARGETS data
app.get('/api/targets', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const result = await pool.request().query('SELECT * FROM TARGETS ORDER BY NAME_OF_THE_CAMPUS, Stream');
        res.json(result.recordset);
    } catch (err) {
        console.error("[Targets] ERROR:", err);
        res.status(500).send(err.message);
    }
});

// --- TEST WISE IMPROVEMENTS ENDPOINTS ---
app.get('/api/test-improvements/stats', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const where = buildWhereClause(req);

        const isValid = "Test IS NOT NULL AND Test != ''";
        const finalWhere = where ? `${where} AND ${isValid}` : `WHERE ${isValid}`;

        const query = `
            SELECT 
                Test, 
                MAX(DATE) as DATE,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 710 THEN 1 ELSE 0 END) as cat1,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 700 THEN 1 ELSE 0 END) as cat2,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 685 THEN 1 ELSE 0 END) as cat3,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 655 THEN 1 ELSE 0 END) as cat4,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 640 THEN 1 ELSE 0 END) as cat5,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 595 THEN 1 ELSE 0 END) as cat6,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 570 THEN 1 ELSE 0 END) as cat7,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 550 THEN 1 ELSE 0 END) as cat8,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 530 THEN 1 ELSE 0 END) as cat9,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 490 THEN 1 ELSE 0 END) as cat10,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 450 THEN 1 ELSE 0 END) as cat11,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 490 AND CAST(Tot_720 AS FLOAT) < 530 THEN 1 ELSE 0 END) as cat12,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 450 AND CAST(Tot_720 AS FLOAT) < 490 THEN 1 ELSE 0 END) as cat13,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 400 AND CAST(Tot_720 AS FLOAT) < 450 THEN 1 ELSE 0 END) as cat14,
                SUM(CASE WHEN CAST(Tot_720 AS FLOAT) >= 350 AND CAST(Tot_720 AS FLOAT) < 400 THEN 1 ELSE 0 END) as cat15,
                AVG(CAST(Botany AS FLOAT)) as avg_bot,
                AVG(CAST(Zoology AS FLOAT)) as avg_zoo,
                AVG(CAST(Physics AS FLOAT)) as avg_phy,
                AVG(CAST(Chemistry AS FLOAT)) as avg_che,
                AVG(CAST(Tot_720 AS FLOAT)) as avg_tot,
                COUNT(STUD_ID) as student_count
            FROM MEDICAL_RESULT
            ${finalWhere}
            GROUP BY Test
            ORDER BY STR_TO_DATE(REPLACE(MAX(DATE), '/', '-'), '%d-%m-%Y') ASC
        `;

        const result = await pool.request().query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error("[Test Improvements Stats] ERROR:", err);
        res.status(500).send(err.message);
    }
});

app.get('/api/test-improvements/averages', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const baseWhere = buildWhereClause(req, { ignoreCategory: true });
        const cat = req.query.category;

        let categoryClause = '';
        if (cat) {
            if (cat === 'cat1') categoryClause = "avg_tot >= 710";
            else if (cat === 'cat2') categoryClause = "avg_tot >= 700";
            else if (cat === 'cat3') categoryClause = "avg_tot >= 685";
            else if (cat === 'cat4') categoryClause = "avg_tot >= 655";
            else if (cat === 'cat5') categoryClause = "avg_tot >= 640";
            else if (cat === 'cat6') categoryClause = "avg_tot >= 595";
            else if (cat === 'cat7') categoryClause = "avg_tot >= 570";
            else if (cat === 'cat8') categoryClause = "avg_tot >= 550";
            else if (cat === 'cat9') categoryClause = "avg_tot >= 530";
            else if (cat === 'cat10') categoryClause = "avg_tot >= 490";
            else if (cat === 'cat11') categoryClause = "avg_tot >= 450";
            else if (cat === 'cat12') categoryClause = "avg_tot >= 490 AND avg_tot < 530";
            else if (cat === 'cat13') categoryClause = "avg_tot >= 450 AND avg_tot < 490";
            else if (cat === 'cat14') categoryClause = "avg_tot >= 400 AND avg_tot < 450";
            else if (cat === 'cat15') categoryClause = "avg_tot >= 350 AND avg_tot < 400";
        }

        const THRESHOLD_CUTOFFS = {
            all: { bot: 180, zoo: 180, phy: 180, che: 180, tot: 720 },
            cat1: { bot: 180, zoo: 180, phy: 180, che: 180, tot: 710 },
            cat2: { bot: 180, zoo: 180, phy: 168, che: 170, tot: 700 },
            cat3: { bot: 175, zoo: 175, phy: 165, che: 170, tot: 685 },
            cat4: { bot: 170, zoo: 170, phy: 150, che: 165, tot: 655 },
            cat5: { bot: 170, zoo: 165, phy: 145, che: 160, tot: 640 },
            cat6: { bot: 165, zoo: 165, phy: 125, che: 140, tot: 595 },
            cat7: { bot: 160, zoo: 160, phy: 120, che: 130, tot: 570 },
            cat8: { bot: 160, zoo: 160, phy: 110, che: 120, tot: 550 },
            cat9: { bot: 160, zoo: 160, phy: 100, che: 110, tot: 530 },
            cat10: { bot: 150, zoo: 150, phy: 80, che: 110, tot: 490 },
            cat11: { bot: 140, zoo: 140, phy: 70, che: 100, tot: 450 },
            cat12: { bot: 155, zoo: 155, phy: 90, che: 110, tot: 530 },
            cat13: { bot: 145, zoo: 145, phy: 75, che: 105, tot: 490 },
            cat14: { bot: 135, zoo: 135, phy: 65, che: 95, tot: 450 },
            cat15: { bot: 125, zoo: 125, phy: 60, che: 80, tot: 400 },
        };
        const currentCutoff = THRESHOLD_CUTOFFS[cat] || THRESHOLD_CUTOFFS.all;

        const query = `
            SELECT 
                AVG(avg_bot) as avg_bot,
                AVG(avg_zoo) as avg_zoo,
                AVG(avg_phy) as avg_phy,
                AVG(avg_che) as avg_che,
                AVG(avg_tot) as avg_tot,
                COUNT(*) as student_count,
                SUM(CASE WHEN avg_bot < ${currentCutoff.bot} THEN 1 ELSE 0 END) as bot_fail,
                SUM(CASE WHEN avg_zoo < ${currentCutoff.zoo} THEN 1 ELSE 0 END) as zoo_fail,
                SUM(CASE WHEN avg_phy < ${currentCutoff.phy} THEN 1 ELSE 0 END) as phy_fail,
                SUM(CASE WHEN avg_che < ${currentCutoff.che} THEN 1 ELSE 0 END) as che_fail
            FROM (
                SELECT 
                    STUD_ID,
                    AVG(CAST(Botany AS FLOAT)) as avg_bot,
                    AVG(CAST(Zoology AS FLOAT)) as avg_zoo,
                    AVG(CAST(Physics AS FLOAT)) as avg_phy,
                    AVG(CAST(Chemistry AS FLOAT)) as avg_che,
                    AVG(CAST(Tot_720 AS FLOAT)) as avg_tot
                FROM MEDICAL_RESULT
                ${baseWhere}
                GROUP BY STUD_ID
            ) t
            ${categoryClause ? `WHERE ${categoryClause}` : ''}
        `;
        const result = await pool.request().query(query);
        res.json(result.recordset[0] || { avg_bot: 0, avg_zoo: 0, avg_phy: 0, avg_che: 0, avg_tot: 0, student_count: 0 });
    } catch (err) {
        console.error("[Test Improvements Averages] ERROR:", err);
        res.status(500).send(err.message);
    }
});

app.get('/api/test-improvements/students', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const where = buildWhereClause(req);
        const groupByStudent = req.query.groupByStudent === 'true';

        let query;
        if (groupByStudent) {
            query = `
                SELECT 
                    TRIM(STUD_ID) as STUD_ID,
                    MAX(NAME_OF_THE_STUDENT) as name,
                    MAX(CAMPUS_NAME) as campus,
                    MAX(Stream) as stream,
                    AVG(CAST(Tot_720 AS FLOAT)) as tot,
                    AVG(CAST(Botany AS FLOAT)) as bot,
                    AVG(CAST(Zoology AS FLOAT)) as zoo,
                    AVG(CAST(Physics AS FLOAT)) as phy,
                    AVG(CAST(Chemistry AS FLOAT)) as che,
                    COUNT(*) as exam_count
                FROM MEDICAL_RESULT
                ${where}
                GROUP BY TRIM(STUD_ID)
                ORDER BY AVG(CAST(Tot_720 AS FLOAT)) DESC
            `;
        } else {
            query = `
                SELECT 
                    STUD_ID,
                    NAME_OF_THE_STUDENT as name,
                    CAMPUS_NAME as campus,
                    Stream as stream,
                    CAST(Tot_720 AS FLOAT) as tot,
                    CAST(Botany AS FLOAT) as bot,
                    CAST(Zoology AS FLOAT) as zoo,
                    CAST(Physics AS FLOAT) as phy,
                    CAST(Chemistry AS FLOAT) as che
                FROM MEDICAL_RESULT
                ${where}
                ORDER BY CAST(Tot_720 AS FLOAT) DESC
            `;
        }
        const result = await pool.request().query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error("[Test Improvements Students] ERROR:", err);
        res.status(500).send(err.message);
    }
});

// --- ERP REPORT API ENDPOINTS ---

// Get ERP Filter Options
app.get('/api/erp/filters', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        // Frontend sends 'campus', but we use 'Branch' in ERP_REPORT table.
        // We handle both for compatibility.
        const { branch, campus, stream, testType, test } = req.query;
        const activeBranch = branch || campus;

        console.log(`[ERP Filters]Request: branch = ${activeBranch}, stream = ${stream}, testType = ${testType}, test = ${test} `);

        const buildOptionClause = (column, values) => {
            if (!values || values === 'All' || values === '__ALL__') return null;
            const valArray = Array.isArray(values) ? values : [values];

            // --- STREAM GROUPING LOGIC ---
            let selection = [...valArray];
            if (column === 'Stream') {
                const groups = {
                    'JR ELITE': ['JR ELITE', 'JR ELITE & AIIMS'],
                    'JR AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS'],
                    'SR ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02', 'SR-ELITE', 'SR ELITE-SET-01', 'SR ELITE-SET-02']
                };
                valArray.forEach(v => {
                    const upperV = v ? v.toString().trim().toUpperCase().replace(/-/g, '_') : '';
                    if (groups[upperV]) {
                        selection = [...new Set([...selection, ...groups[upperV]])];
                    }
                });
            }

            const cleanValues = selection
                .map(v => v ? v.toString().trim().toUpperCase() : '')
                .filter(v => v !== '' && v !== '__ALL__')
                .map(v => v.replace(/'/g, "''"));

            if (cleanValues.length === 0) return null;
            const list = cleanValues.map(v => `'${v}'`).join(',');
            return `UPPER(TRIM(${column})) IN (${list})`;
        };

        const branchClause = buildOptionClause('Branch', activeBranch);
        const streamClause = buildOptionClause('Stream', stream);
        const testTypeClause = buildOptionClause('Test_Type', testType);
        const testClause = buildOptionClause('Test', test);

        const sWhere = branchClause ? `WHERE ${branchClause}` : 'WHERE 1=1';

        let ttClauses = [];
        if (branchClause) ttClauses.push(branchClause);
        if (streamClause) ttClauses.push(streamClause);
        const ttWhere = ttClauses.length > 0 ? `WHERE ${ttClauses.join(' AND ')}` : 'WHERE 1=1';

        let tClauses = [...ttClauses];
        if (testTypeClause) tClauses.push(testTypeClause);
        const tWhere = tClauses.length > 0 ? `WHERE ${tClauses.join(' AND ')}` : 'WHERE 1=1';

        let topClauses = [...tClauses];
        if (testClause) topClauses.push(testClause);
        const topWhere = topClauses.length > 0 ? `WHERE ${topClauses.join(' AND ')}` : 'WHERE 1=1';

        const queryDistinct = async (column, whereStr) => {
            const cleanWhere = whereStr ? whereStr : 'WHERE 1=1';
            try {
                const q = `
                    SELECT DISTINCT val FROM (
                        SELECT TRIM(${column}) as val FROM ERP_REPORT ${cleanWhere} AND ${column} IS NOT NULL AND ${column} != ''
                        UNION
                        SELECT TRIM(${column}) as val FROM ERP_ERROR_COUNTS ${cleanWhere} AND ${column} IS NOT NULL AND ${column} != ''
                    ) AS combined ORDER BY val
                `;
                const res = await pool.request().query(q);
                return (res.recordset || []).map(r => ({ [column]: r.val }));
            } catch (e) {
                console.error(`[queryDistinct Fallback for ${column}]:`, e.message);
                const fallbackQ = `SELECT DISTINCT TRIM(${column}) as ${column} FROM ERP_ERROR_COUNTS ${cleanWhere} AND ${column} IS NOT NULL AND ${column} != '' ORDER BY ${column}`;
                const res = await pool.request().query(fallbackQ);
                return res.recordset || [];
            }
        };

        const [branchesList, streamsList, testTypesList, testsList, topList] = await Promise.all([
            queryDistinct('Branch', ''),
            queryDistinct('Stream', sWhere),
            queryDistinct('Test_Type', ttWhere),
            queryDistinct('Test', tWhere),
            queryDistinct('Top_ALL', topWhere)
        ]);

        const branchesRes = { recordset: branchesList };
        const streamsRes = { recordset: streamsList };
        const testTypesRes = { recordset: testTypesList };
        const testsRes = { recordset: testsList };
        const topRes = { recordset: topList };

        // SMART PRUNING for Admin Dashboard
        let prunedTopAll = (topRes.recordset || []).map(r => r.Top_ALL).filter(Boolean);
        const streamStr = JSON.stringify(stream || '').toUpperCase();
        if (streamStr.includes('SR') || streamStr.includes('SENIOR')) {
            prunedTopAll = prunedTopAll.filter(t => !t.toUpperCase().includes('JR ') && !t.toUpperCase().includes('JUNIOR'));
        } else if (streamStr.includes('JR') || streamStr.includes('JUNIOR')) {
            prunedTopAll = prunedTopAll.filter(t => !t.toUpperCase().includes('SR ') && !t.toUpperCase().includes('SENIOR'));
        }

        res.json({
            campuses: (branchesRes.recordset || []).map(r => r.Branch).filter(Boolean),
            streams: (streamsRes.recordset || []).map(r => r.Stream).filter(Boolean),
            testTypes: (testTypesRes.recordset || []).map(r => r.Test_Type).filter(Boolean),
            tests: (testsRes.recordset || []).map(r => r.Test).filter(Boolean),
            topAll: [...new Set(prunedTopAll)]
        });
    } catch (err) {
        console.error("[ERP Filters] ERROR:", err);
        res.status(500).json({ error: "Server Error", details: err.message });
    }
});

// Shared helper to build UPPER(TRIM(field)) IN (...) filter clauses for ERP queries
const buildErpInClause = (field, value) => {
    if (!value || value === 'All' || value === 'ALL' || value === '__ALL__') return null;
    const valArray = Array.isArray(value) ? value : [value];

    let selection = [...valArray];
    if (field === 'Stream') {
        const groups = {
            'JR ELITE': ['JR ELITE', 'JR ELITE & AIIMS'],
            'JR AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS'],
            'SR ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02']
        };
        valArray.forEach(v => {
            if (groups[v]) {
                selection = [...new Set([...selection, ...groups[v]])];
            }
        });
    }

    const cleanValues = selection
        .map(v => v ? v.toString().trim().toUpperCase().replace(/'/g, "''") : '')
        .filter(v => Boolean(v) && v !== 'ALL' && v !== '__ALL__');
    if (cleanValues.length === 0) return null;
    return `UPPER(TRIM(${field})) IN(${cleanValues.map(v => `'${v}'`).join(',')})`;
};

// Get cascading Question Metadata Filter Options (Topic, Sub_Topic, Question_Type, Statement) for Error Report
app.get('/api/erp/question-filters', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { branch, campus, stream, testType, test, topAll, subject, topic, subTopic, questionType } = req.query;

        const baseClauses = [`(UPPER(TRIM(W_U)) = 'W' OR UPPER(TRIM(W_U)) = 'U')`];
        const pushClause = (target, field, value) => {
            const c = buildErpInClause(field, value);
            if (c) target.push(c);
        };

        pushClause(baseClauses, 'Branch', branch || campus);
        pushClause(baseClauses, 'Stream', stream);
        pushClause(baseClauses, 'Test_Type', testType);
        pushClause(baseClauses, 'Test', test);
        pushClause(baseClauses, 'Top_ALL', topAll);
        pushClause(baseClauses, 'Subject', subject);

        const queryDistinctMeta = async (column, extraClauses = []) => {
            const allClauses = [
                ...baseClauses,
                ...extraClauses,
                `${column} IS NOT NULL`,
                `TRIM(${column}) != ''`,
                `TRIM(${column}) != '--'`
            ];
            const q = `SELECT DISTINCT TRIM(${column}) AS val FROM ERP_REPORT WHERE ${allClauses.join(' AND ')} ORDER BY val`;
            const result = await pool.request().query(q);
            return (result.recordset || []).map(r => r.val).filter(Boolean);
        };

        const topicExtra = [];
        const subTopicExtra = [];
        pushClause(subTopicExtra, 'Topic', topic);

        const qTypeExtra = [...subTopicExtra];
        pushClause(qTypeExtra, 'Sub_Topic', subTopic);

        const stmtExtra = [...qTypeExtra];
        pushClause(stmtExtra, 'Question_Type', questionType);

        const [topics, subTopics, questionTypes, statements] = await Promise.all([
            queryDistinctMeta('Topic', topicExtra),
            queryDistinctMeta('Sub_Topic', subTopicExtra),
            queryDistinctMeta('Question_Type', qTypeExtra),
            queryDistinctMeta('Statement', stmtExtra)
        ]);

        res.json({ topics, subTopics, questionTypes, statements });
    } catch (err) {
        console.error("[ERP Question Filters] ERROR:", err);
        res.status(500).json({ error: "Server Error", details: err.message });
    }
});

// Get ERP Data Report
app.all('/api/erp/report', async (req, res) => {
    try {
        const params = req.body && Object.keys(req.body).length > 0 ? { ...req.query, ...req.body } : req.query;
        const year = params.academicYear || '2026';
        const pool = await connectToDb(year);
        const {
            campus, stream, test, testType, topAll, studentSearch, quickSearch,
            subject, topic, subTopic, questionType, statement
        } = params;

        let clauses = [];
        const addClause = (field, value) => {
            const c = buildErpInClause(field, value);
            if (c) clauses.push(c);
        };

        // Map filters to ERP columns
        const effectiveCampus = (campus && (Array.isArray(campus) ? campus.length > 0 : String(campus).trim() !== ''))
            ? campus
            : (params._allowedCampuses || []);
        addClause('Branch', effectiveCampus);
        addClause('Stream', stream);
        addClause('Test', test);
        addClause('Test_Type', testType);
        addClause('Top_ALL', topAll);
        addClause('Subject', subject);
        addClause('Topic', topic);
        addClause('Sub_Topic', subTopic);
        addClause('Question_Type', questionType);
        addClause('Statement', statement);

        const sSearch = Array.isArray(studentSearch) ? studentSearch : (studentSearch ? [studentSearch] : []);
        const cleanIds = sSearch.map(id => id ? id.toString().trim().toUpperCase().replace(/'/g, "''") : '').filter(v => Boolean(v) && v !== '__ALL__' && v !== 'SELECT_ALL');

        const sNames = Array.isArray(req.query.studentNames) ? req.query.studentNames : [];
        const cleanNames = sNames.map(n => n ? n.toString().trim().toUpperCase().replace(/'/g, "''") : '').filter(Boolean);

        let studentClauses = [];
        if (cleanIds.length > 0) {
            cleanIds.forEach(id => {
                studentClauses.push(`TRIM(STUD_ID) = '${id}'`);
                studentClauses.push(`STUD_ID = '${id}'`);
            });
        }
        if (cleanNames.length > 0) {
            cleanNames.forEach(n => {
                studentClauses.push(`UPPER(TRIM(Student_Name)) = '${n}'`);
            });
        }
        if (studentClauses.length > 0) {
            clauses.push(`(${studentClauses.join(' OR ')})`);
        } else if (quickSearch && quickSearch.trim() !== '') {
            const safeSearch = quickSearch.trim().replace(/'/g, "''").toUpperCase();
            clauses.push(`(Student_Name LIKE '%${safeSearch}%' OR STUD_ID LIKE '%${safeSearch}%')`);
        }

        // Filter for W and U only
        clauses.push(`(UPPER(TRIM(W_U)) = 'W' OR UPPER(TRIM(W_U)) = 'U')`);

        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')} ` : '';

        const query = `
        SELECT 
            CAST(STUD_ID AS CHAR) as STUD_ID,
            Student_Name, Branch, Exam_Date, Test_Type, Test, Tot_720, AIR,
            Botany, B_Rank, Zoology, Z_Rank, Physics, P_Rank, Chemistry, C_Rank,
            Q_No, W_U, National_Wide_Error, Q_URL, S_URL, Key_Value, Subject,
            Topic, Sub_Topic, Question_Type, Statement, Year, Top_ALL, Stream, Custom_Heading
        FROM ERP_REPORT 
            ${where}
            ORDER BY
                Student_Name,
                STR_TO_DATE(REPLACE(Exam_Date, '/', '-'), '%d-%m-%Y') DESC,
                Subject,
                CAST(Q_No AS UNSIGNED) ASC,
                Q_No ASC
            LIMIT 50000
        `;

        logQuery(query, req.query);
        const result = await pool.request().query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error("[ERP Report] ERROR:", err);
        res.status(500).send(err.message);
    }
});

// Update Answer Key in ERP_REPORT database table
app.post('/api/erp/update-key', async (req, res) => {
    try {
        const { academicYear, test, qNo, subject, newKey } = req.body;
        if (!test || !qNo || !subject || newKey === undefined) {
            return res.status(400).json({ error: 'Missing required parameters (test, qNo, subject, newKey).' });
        }

        const year = academicYear || '2026';
        const pool = await connectToDb(year);

        const safeTest = String(test).trim().replace(/'/g, "''");
        const safeQNo = String(qNo).trim().replace(/'/g, "''");
        const safeSubject = String(subject).trim().replace(/'/g, "''");
        const safeKey = String(newKey).trim().replace(/'/g, "''");

        const updateQuery = `
            UPDATE ERP_REPORT 
            SET Key_Value = '${safeKey}' 
            WHERE UPPER(TRIM(Test)) = UPPER('${safeTest}') 
            AND CAST(Q_No AS CHAR) = '${safeQNo}' 
            AND UPPER(TRIM(Subject)) = UPPER('${safeSubject}')
        `;

        logQuery(updateQuery, req.body);
        const result = await pool.request().query(updateQuery);

        res.json({ success: true, updatedRows: result.rowsAffected || 1, message: 'Answer key updated successfully across all reports.' });
    } catch (err) {
        console.error("[ERP Key Update] ERROR:", err);
        res.status(500).json({ error: err.message });
    }
});


// New endpoint: Error Count report (Test wise counts)
app.get('/api/erp/error-count-report', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { campus, stream, test, testType, topAll, studentSearch, quickSearch, minTot: minTotRaw } = req.query;
        const minTot = (minTotRaw !== undefined && minTotRaw !== null && String(minTotRaw).trim() !== '' && !isNaN(Number(minTotRaw)))
            ? Number(minTotRaw)
            : null;

        let clauses = [];
        const addClause = (field, value) => {
            if (!value || value === 'All' || value === '__ALL__') return;
            const valArray = Array.isArray(value) ? value : [value];

            // --- STREAM GROUPING LOGIC ---
            let selection = [...valArray];
            if (field === 'Stream') {
                const groups = {
                    'JR ELITE': ['JR ELITE', 'JR ELITE & AIIMS'],
                    'JR AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS'],
                    'SR ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02']
                };
                valArray.forEach(v => {
                    if (groups[v]) {
                        selection = [...new Set([...selection, ...groups[v]])];
                    }
                });
            }

            const cleanValues = selection
                .map(v => v ? v.toString().trim().toUpperCase().replace(/'/g, "''") : '')
                .filter(Boolean);

            if (cleanValues.length === 0) return;
            clauses.push(`${field} IN(${cleanValues.map(v => `'${v}'`).join(',')})`);
        };

        addClause('Branch', campus);
        addClause('Stream', stream);
        addClause('Test', test);
        addClause('Test_Type', testType);
        addClause('Top_ALL', topAll);

        const sSearch = Array.isArray(studentSearch) ? studentSearch : (studentSearch ? [studentSearch] : []);
        const cleanIds = sSearch.map(id => id ? id.toString().trim().toUpperCase().replace(/'/g, "''") : '').filter(v => Boolean(v) && v !== '__ALL__' && v !== 'SELECT_ALL');

        if (cleanIds.length > 0) {
            clauses.push(`STUD_ID IN(${cleanIds.map(v => `'${v}'`).join(',')})`);
        } else if (quickSearch && quickSearch.trim() !== '') {
            const safeSearch = quickSearch.trim().replace(/'/g, "''").toUpperCase();
            clauses.push(`(Student_Name LIKE '%${safeSearch}%' OR STUD_ID LIKE '%${safeSearch}%')`);
        }

        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')} ` : '';

        let recordset = [];

        try {
            const countsQuery = `
                SELECT
                    CAST(STUD_ID AS CHAR) as STUD_ID,
                    Student_Name as name,
                    Branch as campus,
                    Test,
                    Tot_720 as tot,
                    AIR as air,
                    Botany as bot,
                    B_Rank as bot_rank,
                    Bot_W as bot_w,
                    Bot_U as bot_u,
                    Zoology as zoo,
                    Z_Rank as zoo_rank,
                    Zoo_W as zoo_w,
                    Zoo_U as zoo_u,
                    Physics as phy,
                    P_Rank as phy_rank,
                    Phy_W as phy_w,
                    Phy_U as phy_u,
                    Chemistry as che,
                    C_Rank as che_rank,
                    Che_W as che_w,
                    Che_U as che_u
                FROM ERP_ERROR_COUNTS
                ${where}
                ORDER BY Student_Name, Test
            `;
            logQuery(countsQuery, req.query);
            const countsRes = await pool.request().query(countsQuery);
            if (countsRes.recordset && countsRes.recordset.length > 0) {
                recordset = countsRes.recordset;
            }
        } catch (e) {
            // Fallback to ERP_REPORT if table ERP_ERROR_COUNTS doesn't exist yet
        }

        if (recordset.length === 0) {
            const fallbackQuery = `
            SELECT
                CAST(STUD_ID AS CHAR) as STUD_ID,
                MAX(Student_Name) as name,
                MAX(Branch) as campus,
                Test,
                MAX(CASE WHEN Tot_720 != '' THEN Tot_720 + 0 ELSE 0 END) as tot,
                MAX(CASE WHEN AIR != '' THEN AIR + 0 ELSE 0 END) as air,
                MAX(CASE WHEN Botany != '' THEN Botany + 0 ELSE 0 END) as bot,
                MAX(CASE WHEN B_Rank != '' THEN B_Rank + 0 ELSE 0 END) as bot_rank,
                MAX(CASE WHEN Zoology != '' THEN Zoology + 0 ELSE 0 END) as zoo,
                MAX(CASE WHEN Z_Rank != '' THEN Z_Rank + 0 ELSE 0 END) as zoo_rank,
                MAX(CASE WHEN Physics != '' THEN Physics + 0 ELSE 0 END) as phy,
                MAX(CASE WHEN P_Rank != '' THEN P_Rank + 0 ELSE 0 END) as phy_rank,
                MAX(CASE WHEN Chemistry != '' THEN Chemistry + 0 ELSE 0 END) as che,
                MAX(CASE WHEN C_Rank != '' THEN C_Rank + 0 ELSE 0 END) as che_rank,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'BOTANY' AND UPPER(TRIM(W_U)) = 'W' THEN 1 ELSE 0 END) as bot_w,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'BOTANY' AND UPPER(TRIM(W_U)) = 'U' THEN 1 ELSE 0 END) as bot_u,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'ZOOLOGY' AND UPPER(TRIM(W_U)) = 'W' THEN 1 ELSE 0 END) as zoo_w,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'ZOOLOGY' AND UPPER(TRIM(W_U)) = 'U' THEN 1 ELSE 0 END) as zoo_u,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'PHYSICS' AND UPPER(TRIM(W_U)) = 'W' THEN 1 ELSE 0 END) as phy_w,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'PHYSICS' AND UPPER(TRIM(W_U)) = 'U' THEN 1 ELSE 0 END) as phy_u,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'CHEMISTRY' AND UPPER(TRIM(W_U)) = 'W' THEN 1 ELSE 0 END) as che_w,
                SUM(CASE WHEN UPPER(TRIM(Subject)) = 'CHEMISTRY' AND UPPER(TRIM(W_U)) = 'U' THEN 1 ELSE 0 END) as che_u
                FROM ERP_REPORT 
                ${where}
                GROUP BY STUD_ID, Test
                ORDER BY name, Test
            `;
            logQuery(fallbackQuery, req.query);
            const fallbackRes = await pool.request().query(fallbackQuery);
            recordset = fallbackRes.recordset || [];
        }

        const result = { recordset };

        // Group results by student for easier side-by-side rendering
        const studentsMap = {};
        const allTests = new Set();

        result.recordset.forEach(row => {
            const sId = row.STUD_ID;
            if (!studentsMap[sId]) {
                studentsMap[sId] = {
                    STUD_ID: sId,
                    name: row.name,
                    campus: row.campus,
                    tests: {}
                };
            }
            studentsMap[sId].tests[row.Test] = {
                tot: row.tot,
                air: row.air,
                bot: row.bot,
                bot_rank: row.bot_rank,
                bot_w: row.bot_w,
                bot_u: row.bot_u,
                zoo: row.zoo,
                zoo_rank: row.zoo_rank,
                zoo_w: row.zoo_w,
                zoo_u: row.zoo_u,
                phy: row.phy,
                phy_rank: row.phy_rank,
                phy_w: row.phy_w,
                phy_u: row.phy_u,
                che: row.che,
                che_rank: row.che_rank,
                che_w: row.che_w,
                che_u: row.che_u
            };
            allTests.add(row.Test);
        });

        res.json({
            students: Object.values(studentsMap),
            tests: Array.from(allTests).sort()
        });

    } catch (err) {
        console.error("[ERP Error Count Report] ERROR:", err);
        res.status(500).send(err.message);
    }
});


// NEET(Micro) Report: Student-level W/U question lists & percentages + Campus-wise Top-10 W/U Summary
app.get('/api/erp/neet-micro', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { campus, stream, test, testType, topAll, studentSearch, quickSearch, minTot: minTotRaw } = req.query;
        const minTot = (minTotRaw !== undefined && minTotRaw !== null && String(minTotRaw).trim() !== '' && !isNaN(Number(minTotRaw)))
            ? Number(minTotRaw)
            : null;

        let baseClauses = [];
        const addClause = (field, value) => {
            const c = buildErpInClause(field, value);
            if (c) baseClauses.push(c);
        };

        const effectiveCampus = (campus && (Array.isArray(campus) ? campus.length > 0 : String(campus).trim() !== ''))
            ? campus
            : (req.query._allowedCampuses || []);

        addClause('Branch', effectiveCampus);
        addClause('Stream', stream);
        addClause('Test', test);
        addClause('Test_Type', testType);
        addClause('Top_ALL', topAll);

        const sSearch = Array.isArray(studentSearch) ? studentSearch : (studentSearch ? [studentSearch] : []);
        const cleanIds = sSearch
            .map(id => id ? id.toString().trim().toUpperCase().replace(/'/g, "''") : '')
            .filter(v => Boolean(v) && v !== '__ALL__' && v !== 'SELECT_ALL');

        if (cleanIds.length > 0) {
            const idClauses = cleanIds.map(id => `TRIM(STUD_ID) = '${id}'`).join(' OR ');
            baseClauses.push(`(${idClauses})`);
        } else if (quickSearch && quickSearch.trim() !== '') {
            const safeSearch = quickSearch.trim().replace(/'/g, "''").toUpperCase();
            baseClauses.push(`(UPPER(Student_Name) LIKE '%${safeSearch}%' OR UPPER(STUD_ID) LIKE '%${safeSearch}%')`);
        }

        // 1. Fetch ALL students' marks & W/U counts from ERP_ERROR_COUNTS (includes ALL + TOP categories)
        let countRows = [];
        try {
            const countsClauses = [
                ...baseClauses,
                `Student_Name IS NOT NULL`,
                `TRIM(Student_Name) != ''`,
                `Branch IS NOT NULL`,
                `TRIM(Branch) != ''`
            ];
            const countsWhere = `WHERE ${countsClauses.join(' AND ')}`;
            const countsQuery = `
                SELECT
                    CAST(STUD_ID AS CHAR) AS STUD_ID,
                    Student_Name,
                    Branch,
                    Exam_Date,
                    Test_Type,
                    Test,
                    Stream,
                    Top_ALL,
                    Custom_Heading,
                    Tot_720,
                    AIR,
                    Botany, B_Rank, Bot_W, Bot_U,
                    Zoology, Z_Rank, Zoo_W, Zoo_U,
                    Physics, P_Rank, Phy_W, Phy_U,
                    Chemistry, C_Rank, Che_W, Che_U
                FROM ERP_ERROR_COUNTS
                ${countsWhere}
                ORDER BY Test, Tot_720 DESC, Student_Name ASC
            `;
            logQuery(countsQuery, req.query);
            const countsRes = await pool.request().query(countsQuery);
            countRows = countsRes.recordset || [];
        } catch (e) {
            // ERP_ERROR_COUNTS might not exist on legacy DBs; gracefully continue with ERP_REPORT
        }

        // 2. Fetch question-level W and U records from ERP_REPORT
        const erpClauses = [
            ...baseClauses,
            `(UPPER(TRIM(W_U)) = 'W' OR UPPER(TRIM(W_U)) = 'U')`
        ];
        const erpWhere = `WHERE ${erpClauses.join(' AND ')}`;

        const query = `
            SELECT
                CAST(STUD_ID AS CHAR) AS STUD_ID,
                MAX(Student_Name) AS Student_Name,
                MAX(Branch) AS Branch,
                MAX(Exam_Date) AS Exam_Date,
                MAX(Test_Type) AS Test_Type,
                Test,
                MAX(Stream) AS Stream,
                MAX(Top_ALL) AS Top_ALL,
                MAX(Custom_Heading) AS Custom_Heading,
                MAX(CAST(NULLIF(TRIM(Tot_720), '') AS SIGNED)) AS Tot_720,
                MAX(CAST(NULLIF(TRIM(AIR), '') AS SIGNED)) AS AIR,
                MAX(CAST(NULLIF(TRIM(Botany), '') AS SIGNED)) AS Botany,
                MAX(CAST(NULLIF(TRIM(B_Rank), '') AS SIGNED)) AS B_Rank,
                MAX(CAST(NULLIF(TRIM(Zoology), '') AS SIGNED)) AS Zoology,
                MAX(CAST(NULLIF(TRIM(Z_Rank), '') AS SIGNED)) AS Z_Rank,
                MAX(CAST(NULLIF(TRIM(Physics), '') AS SIGNED)) AS Physics,
                MAX(CAST(NULLIF(TRIM(P_Rank), '') AS SIGNED)) AS P_Rank,
                MAX(CAST(NULLIF(TRIM(Chemistry), '') AS SIGNED)) AS Chemistry,
                MAX(CAST(NULLIF(TRIM(C_Rank), '') AS SIGNED)) AS C_Rank,
                UPPER(TRIM(Subject)) AS Subject,
                UPPER(TRIM(W_U)) AS W_U,
                Q_No
            FROM ERP_REPORT
            ${erpWhere}
            GROUP BY Test, STUD_ID, UPPER(TRIM(Subject)), UPPER(TRIM(W_U)), Q_No
            ORDER BY Test, STUD_ID, CAST(Q_No AS UNSIGNED) ASC
        `;

        logQuery(query, req.query);
        const result = await pool.request().query(query);
        const rows = result.recordset || [];

        const normalizeSubject = (subj, qNoNum) => {
            const s = String(subj || '').trim().toUpperCase();
            if (s === 'BOTANY' || s === 'BOT') return 'BOTANY';
            if (s === 'ZOOLOGY' || s === 'ZOO') return 'ZOOLOGY';
            if (s === 'PHYSICS' || s === 'PHY') return 'PHYSICS';
            if (s === 'CHEMISTRY' || s === 'CHE' || s === 'CHEM') return 'CHEMISTRY';
            if (qNoNum >= 1 && qNoNum <= 45) return 'BOTANY';
            if (qNoNum >= 46 && qNoNum <= 90) return 'ZOOLOGY';
            if (qNoNum >= 91 && qNoNum <= 135) return 'PHYSICS';
            if (qNoNum >= 136 && qNoNum <= 200) return 'CHEMISTRY';
            return 'BOTANY';
        };

        // Group by Test
        const testsMap = new Map();
        const ensureTestEntry = (testName, meta = {}) => {
            if (!testsMap.has(testName)) {
                testsMap.set(testName, {
                    test: testName,
                    examDate: meta.Exam_Date || '',
                    stream: meta.Stream || '',
                    testType: meta.Test_Type || '',
                    customHeading: meta.Custom_Heading || '',
                    studentsMap: new Map(),
                    // For Image-Based Top-10 W&U summary (uses question-level ERP_REPORT students)
                    questionMap: { BOTANY: new Map(), ZOOLOGY: new Map(), PHYSICS: new Map(), CHEMISTRY: new Map() },
                    campusStudents: new Map()
                });
            }
            const tEntry = testsMap.get(testName);
            if (!tEntry.examDate && meta.Exam_Date) tEntry.examDate = meta.Exam_Date;
            if (!tEntry.stream && meta.Stream) tEntry.stream = meta.Stream;
            if (!tEntry.testType && meta.Test_Type) tEntry.testType = meta.Test_Type;
            if (!tEntry.customHeading && meta.Custom_Heading) tEntry.customHeading = meta.Custom_Heading;
            return tEntry;
        };

        // Populate all students from ERP_ERROR_COUNTS first
        countRows.forEach(r => {
            const testName = (r.Test || '').trim();
            if (!testName) return;
            const tEntry = ensureTestEntry(testName, r);
            const studId = String(r.STUD_ID || '').trim();
            if (!studId) return;
            const campusName = String(r.Branch || '').trim() || 'UNKNOWN';

            if (!tEntry.studentsMap.has(studId)) {
                tEntry.studentsMap.set(studId, {
                    idNo: studId,
                    name: String(r.Student_Name || '').trim(),
                    sec: 'NA',
                    mode: 'OFFLINE',
                    campus: campusName,
                    topAll: r.Top_ALL || '',
                    tot: Number(r.Tot_720) || 0,
                    air: Number(r.AIR) || 0,
                    bot: Number(r.Botany) || 0,
                    botRank: Number(r.B_Rank) || 0,
                    zoo: Number(r.Zoology) || 0,
                    zooRank: Number(r.Z_Rank) || 0,
                    phy: Number(r.Physics) || 0,
                    phyRank: Number(r.P_Rank) || 0,
                    che: Number(r.Chemistry) || 0,
                    cheRank: Number(r.C_Rank) || 0,
                    dbBotW: Number(r.Bot_W) || 0,
                    dbBotU: Number(r.Bot_U) || 0,
                    dbZooW: Number(r.Zoo_W) || 0,
                    dbZooU: Number(r.Zoo_U) || 0,
                    dbPhyW: Number(r.Phy_W) || 0,
                    dbPhyU: Number(r.Phy_U) || 0,
                    dbCheW: Number(r.Che_W) || 0,
                    dbCheU: Number(r.Che_U) || 0,
                    botW: new Set(), botU: new Set(),
                    zooW: new Set(), zooU: new Set(),
                    phyW: new Set(), phyU: new Set(),
                    cheW: new Set(), cheU: new Set()
                });
            }
        });

        // Merge question-level W/U records from ERP_REPORT
        rows.forEach(r => {
            const testName = (r.Test || '').trim();
            if (!testName) return;

            const tEntry = ensureTestEntry(testName, r);
            const studId = String(r.STUD_ID || '').trim();
            const campusName = String(r.Branch || '').trim() || 'UNKNOWN';
            if (!tEntry.campusStudents.has(campusName)) tEntry.campusStudents.set(campusName, new Set());
            tEntry.campusStudents.get(campusName).add(studId);

            if (!tEntry.studentsMap.has(studId)) {
                tEntry.studentsMap.set(studId, {
                    idNo: studId,
                    name: String(r.Student_Name || '').trim(),
                    sec: 'NA',
                    mode: 'OFFLINE',
                    campus: campusName,
                    topAll: r.Top_ALL || '',
                    tot: Number(r.Tot_720) || 0,
                    air: Number(r.AIR) || 0,
                    bot: Number(r.Botany) || 0,
                    botRank: Number(r.B_Rank) || 0,
                    zoo: Number(r.Zoology) || 0,
                    zooRank: Number(r.Z_Rank) || 0,
                    phy: Number(r.Physics) || 0,
                    phyRank: Number(r.P_Rank) || 0,
                    che: Number(r.Chemistry) || 0,
                    cheRank: Number(r.C_Rank) || 0,
                    dbBotW: 0, dbBotU: 0,
                    dbZooW: 0, dbZooU: 0,
                    dbPhyW: 0, dbPhyU: 0,
                    dbCheW: 0, dbCheU: 0,
                    botW: new Set(), botU: new Set(),
                    zooW: new Set(), zooU: new Set(),
                    phyW: new Set(), phyU: new Set(),
                    cheW: new Set(), cheU: new Set()
                });
            }

            const sObj = tEntry.studentsMap.get(studId);
            if ((Number(r.Tot_720) || 0) > sObj.tot) sObj.tot = Number(r.Tot_720) || 0;
            if (!sObj.air && r.AIR) sObj.air = Number(r.AIR) || 0;

            const qNum = parseInt(String(r.Q_No || '').replace(/[^0-9]/g, ''), 10);
            if (!Number.isFinite(qNum) || qNum <= 0) return;

            const subj = normalizeSubject(r.Subject, qNum);
            const wu = String(r.W_U || '').trim().toUpperCase();

            if (subj === 'BOTANY') (wu === 'W' ? sObj.botW : sObj.botU).add(qNum);
            else if (subj === 'ZOOLOGY') (wu === 'W' ? sObj.zooW : sObj.zooU).add(qNum);
            else if (subj === 'PHYSICS') (wu === 'W' ? sObj.phyW : sObj.phyU).add(qNum);
            else if (subj === 'CHEMISTRY') (wu === 'W' ? sObj.cheW : sObj.cheU).add(qNum);

            // Track question W+U counts by campus for Image-Based summary
            const qSubjMap = tEntry.questionMap[subj];
            if (!qSubjMap.has(qNum)) {
                qSubjMap.set(qNum, { qNo: qNum, totalSet: new Set(), byCampus: new Map() });
            }
            const qInfo = qSubjMap.get(qNum);
            qInfo.totalSet.add(studId);
            if (!qInfo.byCampus.has(campusName)) qInfo.byCampus.set(campusName, new Set());
            qInfo.byCampus.get(campusName).add(studId);
        });

        const formatQSet = (set, fallbackCount = 0) => {
            const arr = Array.from(set).sort((a, b) => a - b);
            if (arr.length > 0) {
                return {
                    count: arr.length,
                    list: arr.map(q => `Q${q}`).join(',')
                };
            }
            const cnt = Number(fallbackCount) || 0;
            return {
                count: cnt,
                list: cnt > 0 ? '-' : '0'
            };
        };

        const testsPayload = [];
        for (const tEntry of testsMap.values()) {
            let students = Array.from(tEntry.studentsMap.values());
            if (minTot !== null) {
                students = students.filter(s => s.tot >= minTot);
            }
            const allowedIds = new Set(students.map(s => s.idNo));

            // Sort by Tot_720 DESC, AIR ASC, Name ASC
            students.sort((a, b) => {
                if (b.tot !== a.tot) return b.tot - a.tot;
                const aAir = a.air || 999999;
                const bAir = b.air || 999999;
                if (aAir !== bAir) return aAir - bAir;
                return a.name.localeCompare(b.name);
            });

            // Compute State Rank (across all returned students in this test) & Camp Rank (per campus)
            let lastTot = null;
            let stateRank = 0;
            const campusTracker = new Map();

            const formattedStudents = students.map((s, idx) => {
                if (lastTot === null || s.tot !== lastTot) {
                    stateRank = idx + 1;
                    lastTot = s.tot;
                }

                if (!campusTracker.has(s.campus)) {
                    campusTracker.set(s.campus, { count: 0, lastTot: null, rank: 0 });
                }
                const cTr = campusTracker.get(s.campus);
                cTr.count += 1;
                if (cTr.lastTot === null || s.tot !== cTr.lastTot) {
                    cTr.rank = cTr.count;
                    cTr.lastTot = s.tot;
                }

                const botW = formatQSet(s.botW, s.dbBotW);
                const botU = formatQSet(s.botU, s.dbBotU);
                const zooW = formatQSet(s.zooW, s.dbZooW);
                const zooU = formatQSet(s.zooU, s.dbZooU);
                const phyW = formatQSet(s.phyW, s.dbPhyW);
                const phyU = formatQSet(s.phyU, s.dbPhyU);
                const cheW = formatQSet(s.cheW, s.dbCheW);
                const cheU = formatQSet(s.cheU, s.dbCheU);

                return {
                    idNo: s.idNo,
                    name: s.name,
                    sec: s.sec,
                    mode: s.mode,
                    campus: s.campus,
                    tot: s.tot,
                    totPct: (s.tot / 720) * 100,
                    airRank: s.air,
                    stateRank,
                    campRank: cTr.rank,
                    secRank: cTr.rank,
                    bot: s.bot,
                    botRank: s.botRank,
                    botPct: (s.bot / 180) * 100,
                    botWCount: botW.count,
                    botWQs: botW.list,
                    botUCount: botU.count,
                    botUQs: botU.list,
                    zoo: s.zoo,
                    zooRank: s.zooRank,
                    zooPct: (s.zoo / 180) * 100,
                    zooWCount: zooW.count,
                    zooWQs: zooW.list,
                    zooUCount: zooU.count,
                    zooUQs: zooU.list,
                    phy: s.phy,
                    phyRank: s.phyRank,
                    phyPct: (s.phy / 180) * 100,
                    phyWCount: phyW.count,
                    phyWQs: phyW.list,
                    phyUCount: phyU.count,
                    phyUQs: phyU.list,
                    che: s.che,
                    cheRank: s.cheRank,
                    chePct: (s.che / 180) * 100,
                    cheWCount: cheW.count,
                    cheWQs: cheW.list,
                    cheUCount: cheU.count,
                    cheUQs: cheU.list
                };
            });

            // Build Top-10 W+U questions per subject for W & U Summary (respecting minTot threshold)
            const countMatching = (set) => {
                if (minTot === null) return set.size;
                let cnt = 0;
                for (const id of set) {
                    if (allowedIds.has(id)) cnt++;
                }
                return cnt;
            };

            const subjects = ['BOTANY', 'ZOOLOGY', 'PHYSICS', 'CHEMISTRY'];
            const topQuestions = {};
            subjects.forEach(subj => {
                const qList = Array.from(tEntry.questionMap[subj].values())
                    .map(q => ({
                        qNo: q.qNo,
                        label: `Q${q.qNo}`,
                        totalCount: countMatching(q.totalSet),
                        byCampus: q.byCampus
                    }))
                    .filter(q => q.totalCount > 0)
                    .sort((a, b) => (b.totalCount !== a.totalCount ? b.totalCount - a.totalCount : a.qNo - b.qNo))
                    .slice(0, 10);
                topQuestions[subj] = qList;
            });

            const campuses = Array.from(tEntry.campusStudents.entries())
                .map(([campusName, studSet]) => {
                    const studCnt = countMatching(studSet);
                    if (studCnt === 0) return null;
                    const rowCounts = {};
                    subjects.forEach(subj => {
                        topQuestions[subj].forEach(q => {
                            const cSet = q.byCampus.get(campusName);
                            rowCounts[q.label] = cSet ? countMatching(cSet) : 0;
                        });
                    });
                    return {
                        campus: campusName,
                        studentCount: studCnt,
                        counts: rowCounts
                    };
                })
                .filter(Boolean)
                .sort((a, b) => (b.studentCount !== a.studentCount ? b.studentCount - a.studentCount : a.campus.localeCompare(b.campus)));

            const summaryTotalStudents = campuses.reduce((acc, c) => acc + c.studentCount, 0);

            const cleanDate = tEntry.examDate ? `${tEntry.examDate}_` : '';
            const cleanStream = tEntry.stream ? `${tEntry.stream}_` : '';
            const rawCustom = String(tEntry.customHeading || '').trim();
            const customBase = rawCustom
                .replace(/[_ ]*(ERROR ANALYSIS|ALL INDIA[_ ]*MARKS[_ ]*ANALYSIS)\s*$/i, '')
                .trim();
            const baseTitle = customBase || `${cleanDate}${cleanStream}${tEntry.test}`;
            const microHeading = `${baseTitle}_All India_Marks_Analysis`;
            const imageHeading = customBase || `${cleanStream}${tEntry.test}`;

            testsPayload.push({
                test: tEntry.test,
                examDate: tEntry.examDate,
                stream: tEntry.stream,
                customHeading: rawCustom,
                customBase: baseTitle,
                microHeading,
                imageHeading,
                totalStudents: students.length,
                students: formattedStudents,
                imageSummary: {
                    totalStudents: summaryTotalStudents,
                    subjects: {
                        BOTANY: topQuestions.BOTANY.map(q => ({ label: q.label, totalCount: q.totalCount })),
                        ZOOLOGY: topQuestions.ZOOLOGY.map(q => ({ label: q.label, totalCount: q.totalCount })),
                        PHYSICS: topQuestions.PHYSICS.map(q => ({ label: q.label, totalCount: q.totalCount })),
                        CHEMISTRY: topQuestions.CHEMISTRY.map(q => ({ label: q.label, totalCount: q.totalCount }))
                    },
                    campuses
                }
            });
        }

        res.json({ tests: testsPayload });
    } catch (err) {
        console.error("[ERP NEET Micro] ERROR:", err);
        res.status(500).send(err.message);
    }
});


app.get('/api/erp/participants', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { test, studentNames } = req.query;

        const sNames = Array.isArray(studentNames) ? studentNames : [];
        if (sNames.length === 0 || !test) return res.json({});

        const cleanNames = sNames.map(n => `'${n.toString().trim().toUpperCase().replace(/'/g, "''")}'`).join(', ');
        const testList = (Array.isArray(test) ? test : [test]).map(t => `'${t.toString().trim().toUpperCase().replace(/'/g, "''")}'`).join(',');

        // Query MEDICAL_RESULT to see who actually took these tests
        const query = `
            SELECT Test, COUNT(DISTINCT NAME_OF_THE_STUDENT) as count
            FROM MEDICAL_RESULT
            WHERE UPPER(TRIM(NAME_OF_THE_STUDENT)) IN (${cleanNames})
            AND UPPER(TRIM(Test)) IN (${testList})
            GROUP BY Test
        `;

        const result = await pool.request().query(query);
        const counts = {};
        result.recordset.forEach(r => {
            counts[r.Test] = r.count;
        });
        res.json(counts);
    } catch (err) {
        console.error("[ERP Participants] ERROR:", err);
        res.status(500).send(err.message);
    }
});


// --- ADMIN NOTIFICATION SYSTEM ---
const nodemailer = require('nodemailer');

app.post('/api/notify-registration', async (req, res) => {
    const { name, email, password, campus, phone, role } = req.body;
    console.log(`[Email] Sending registration notification via Brevo API for ${name}...`);

    const API_KEY = process.env.BREVO_API_KEY;
    const ADMIN_EMAIL = process.env.EMAIL_USER; // Use your Gmail as the receiver

    if (!API_KEY) {
        console.error("[Email] Missing BREVO_API_KEY in environment");
        return res.status(500).json({ error: "Email API Key missing" });
    }

    try {
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'accept': 'application/json',
                'api-key': API_KEY,
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                sender: { name: "NEET Analysis System", email: ADMIN_EMAIL },
                to: [{ email: ADMIN_EMAIL, name: "Admin" }],
                subject: `⚡ New Principal Registration: ${name}`,
                htmlContent: `
                    <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px; max-width: 600px;">
                        <h2 style="color: #1e40af; margin-top: 0;">New User Pending Approval</h2>
                        <p style="color: #475569;">A new principal has registered on the NEET Analysis Dashboard and is awaiting approval.</p>
                        
                        <table style="width: 100%; border-collapse: collapse; margin-top: 15px;">
                            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold; width: 30%;">Name:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${name}</td></tr>
                            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Campus:</td><td style="padding: 8px; border-bottom: 1px solid #eee; color: #0284c7; font-weight: 600;">${campus}</td></tr>
                            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Email:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${email}</td></tr>
                            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Password:</td><td style="padding: 8px; border-bottom: 1px solid #eee; font-family: monospace; font-weight: bold; color: #dc2626;">${password || 'N/A'}</td></tr>
                            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Phone:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${phone || 'N/A'}</td></tr>
                        </table>

                        <div style="margin-top: 25px; text-align: center;">
                            <a href="https://neet-analysis.web.app/admin" style="background-color: #10b981; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Go to Admin Dashboard to Approve</a>
                        </div>
                    </div>
                `
            })
        });

        const result = await response.json();
        if (response.ok) {
            console.log(`[Email] Notification sent via Brevo! ID: ${result.messageId}`);
            res.json({ success: true, message: "Admin notified" });
        } else {
            throw new Error(result.message || "Failed to send via Brevo");
        }

    } catch (error) {
        console.error("[Email] Brevo API Error:", error.message);
        res.status(500).json({ error: "Failed to send email", details: error.message });
    }
});

// Get ERP Students for Search with Cascading Filters
app.get('/api/erp/students', async (req, res) => {
    try {
        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const { quickSearch, campus, stream, test, testType, topAll, TOP_ALL, studentSearch } = req.query;

        // Helper to add clauses
        let clauses = [];
        const addClause = (field, value) => {
            if (!value || value === 'All' || value === '__ALL__') return;
            const valArray = Array.isArray(value) ? value : [value];

            // --- STREAM GROUPING LOGIC ---
            let selection = [...valArray];
            if (field === 'Stream') {
                const groups = {
                    'JR ELITE': ['JR ELITE', 'JR ELITE & AIIMS'],
                    'JR AIIMS': ['JR AIIMS', 'JR ELITE & AIIMS'],
                    'SR ELITE': ['SR ELITE', 'SR_ELITE_SET_01', 'SR_ELITE_SET_02']
                };
                valArray.forEach(v => {
                    if (groups[v]) {
                        selection = [...new Set([...selection, ...groups[v]])];
                    }
                });
            }

            const cleanValues = selection.map(v => v ? v.toString().trim().toUpperCase().replace(/'/g, "''") : '').filter(Boolean);
            if (cleanValues.length === 0) return;
            clauses.push(`${field} IN (${cleanValues.map(v => `'${v}'`).join(',')})`);
        };

        // Apply Filters
        addClause('Branch', campus);
        addClause('Stream', stream);
        addClause('Test', test);
        addClause('Test_Type', testType);

        // Handle Top_ALL (check both parameter names just in case)
        const finalTopAll = topAll || TOP_ALL;
        addClause('Top_ALL', finalTopAll);

        const sSearch = Array.isArray(studentSearch) ? studentSearch : (studentSearch ? [studentSearch] : []);
        const cleanIds = sSearch.map(id => id ? id.toString().trim().toUpperCase().replace(/'/g, "''") : '').filter(v => Boolean(v) && v !== '__ALL__' && v !== 'SELECT_ALL' && !v.includes('TOP_18'));

        if (cleanIds.length > 0) {
            clauses.push(`TRIM(STUD_ID) IN (${cleanIds.map(v => `'${v}'`).join(',')})`);
        } else if (quickSearch && quickSearch.trim() !== '' && !quickSearch.toUpperCase().includes('TOP 18') && !quickSearch.toUpperCase().includes('TOP_18')) {
            const safeSearch = quickSearch.trim().replace(/'/g, "''").toUpperCase();
            clauses.push(`(UPPER(Student_Name) LIKE '%${safeSearch}%' OR STUD_ID LIKE '%${safeSearch}%')`);
        }

        const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : "WHERE 1=1";

        console.log(`[ERP Students] Filtering with: ${whereClause}`);

        const query = `
            SELECT 
                CAST(STUD_ID AS CHAR) as id, 
                MAX(TRIM(Student_Name)) as name,
                MAX(TRIM(Branch)) as campus,
                MAX(TRIM(Stream)) as stream
            FROM ERP_REPORT 
            ${whereClause} 
            GROUP BY STUD_ID
            ORDER BY name
            LIMIT 10000`;

        const result = await pool.request().query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error("[ERP Students] ERROR:", err);
        res.status(500).send(err.message);
    }
});

// --- TOP 18 STUDENTS API ---
app.get('/api/config/top-18', async (req, res) => {
    try {
        let XLSX;
        try {
            XLSX = require('xlsx');
        } catch (e) {
            console.warn('[TOP 18 API] xlsx module not available:', e.message);
            return res.json({ studentIds: [], students: [] });
        }

        let configPath = path.join(__dirname, '..', 'Uploader_Config.xlsx');
        if (!fs.existsSync(configPath)) {
            configPath = path.join(__dirname, 'Uploader_Config.xlsx');
        }
        if (!fs.existsSync(configPath)) {
            console.warn('[TOP 18 API] Uploader_Config.xlsx not found at', configPath);
            return res.json({ studentIds: [], students: [] });
        }

        const wb = XLSX.readFile(configPath);
        const sheetName = wb.SheetNames.find(s => s.trim().toUpperCase() === 'TOP 18' || s.trim().toUpperCase().includes('TOP 18'));
        if (!sheetName) {
            console.warn('[TOP 18 API] TOP 18 sheet not found in Uploader_Config.xlsx');
            return res.json({ studentIds: [], students: [] });
        }

        const ws = wb.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(ws);
        const ids = [];
        data.forEach(row => {
            const rawId = row['TOP 18'] || row['STUD_ID'] || row['ID'] || row['stud_id'] || Object.values(row)[0];
            if (rawId) {
                const cleanId = String(rawId).trim();
                if (cleanId && !isNaN(cleanId)) {
                    ids.push(cleanId);
                }
            }
        });

        const uniqueIds = [...new Set(ids)];
        if (uniqueIds.length === 0) {
            return res.json({ studentIds: [], students: [] });
        }

        const year = req.query.academicYear || '2026';
        const pool = await connectToDb(year);
        const idListStr = uniqueIds.map(id => `'${id.replace(/'/g, "''")}'`).join(',');

        const query = `
            SELECT 
                CAST(STUD_ID AS CHAR) as id,
                MAX(TRIM(Student_Name)) as name,
                MAX(TRIM(Branch)) as campus,
                MAX(TRIM(Stream)) as stream,
                COUNT(DISTINCT Test) as totalTests
            FROM ERP_REPORT
            WHERE STUD_ID IN (${idListStr})
            GROUP BY STUD_ID
            ORDER BY name
        `;

        const result = await pool.request().query(query);
        const students = result.recordset || [];

        // If any ID from Excel was not found in ERP_REPORT, include placeholder
        const foundIdSet = new Set(students.map(s => String(s.id)));
        uniqueIds.forEach(id => {
            if (!foundIdSet.has(String(id))) {
                students.push({
                    id: String(id),
                    name: `Student (${id})`,
                    campus: 'N/A',
                    stream: 'N/A',
                    totalTests: 0
                });
            }
        });

        res.json({
            studentIds: uniqueIds,
            students: students
        });
    } catch (err) {
        console.error("[TOP 18 API] ERROR:", err);
        res.status(500).json({ error: "Failed to load TOP 18 students", details: err.message });
    }
});

// --- STUDENT PHOTO APIS (TiDB Database) ---
app.get('/api/student-photo/:studentId', async (req, res) => {
    try {
        const studentId = String(req.params.studentId || '').trim();
        const year = req.query.academicYear || '2026';
        if (!studentId) return res.status(400).json({ error: 'studentId is required' });

        const pool = await connectToDb(year);
        const [rows] = await pool.rawPool.query(
            'SELECT student_id, photo_data, mime_type, updated_at FROM student_photos WHERE student_id = ? LIMIT 1',
            [studentId]
        );

        let photo = rows.length > 0 ? rows[0] : null;

        // Fallback: If not found by exact ID, search by suffix/prefix matching (e.g. 246555671 matching 6555671)
        if (!photo && studentId.length >= 6) {
            const [fallbackRows] = await pool.rawPool.query(
                `SELECT student_id, photo_data, mime_type, updated_at 
                 FROM student_photos 
                 WHERE ? LIKE CONCAT('%', student_id) OR student_id LIKE CONCAT('%', ?) 
                 ORDER BY LENGTH(student_id) DESC 
                 LIMIT 1`,
                [studentId, studentId]
            );
            if (fallbackRows.length > 0) {
                photo = fallbackRows[0];
            }
        }

        res.json({ success: true, photo });
    } catch (err) {
        console.error('[StudentPhoto GET] ERROR:', err);
        res.status(500).json({ error: 'Failed to retrieve photo', details: err.message });
    }
});

app.post('/api/student-photo', async (req, res) => {
    try {
        const { studentId, photoData, mimeType, academicYear } = req.body;
        const cleanId = String(studentId || '').trim();
        const year = academicYear || '2026';

        if (!cleanId || !photoData) {
            return res.status(400).json({ error: 'studentId and photoData are required' });
        }

        const pool = await connectToDb(year);
        const mime = mimeType || 'image/jpeg';

        await pool.rawPool.query(
            `INSERT INTO student_photos (student_id, photo_data, mime_type) 
             VALUES (?, ?, ?) 
             ON DUPLICATE KEY UPDATE photo_data = VALUES(photo_data), mime_type = VALUES(mime_type), updated_at = CURRENT_TIMESTAMP`,
            [cleanId, photoData, mime]
        );

        res.json({ success: true, message: 'Photo saved successfully in TiDB', studentId: cleanId });
    } catch (err) {
        console.error('[StudentPhoto POST] ERROR:', err);
        res.status(500).json({ error: 'Failed to save photo in TiDB', details: err.message });
    }
});

app.post('/api/student-photos/batch', async (req, res) => {
    try {
        const { studentIds, academicYear } = req.body;
        const year = academicYear || '2026';

        if (!Array.isArray(studentIds) || studentIds.length === 0) {
            return res.json({ success: true, photos: {} });
        }

        const cleanIds = [...new Set(studentIds.map(id => String(id).trim()).filter(Boolean))];
        if (cleanIds.length === 0) {
            return res.json({ success: true, photos: {} });
        }

        const pool = await connectToDb(year);
        const [rows] = await pool.rawPool.query(
            'SELECT student_id, photo_data, mime_type FROM student_photos WHERE student_id IN (?)',
            [cleanIds]
        );

        const photoMap = {};
        rows.forEach(r => {
            photoMap[r.student_id] = r.photo_data;
        });

        // Fallback for any cleanIds not directly matched
        const missingIds = cleanIds.filter(id => !photoMap[id]);
        if (missingIds.length > 0) {
            const [allPhotos] = await pool.rawPool.query('SELECT student_id, photo_data FROM student_photos');
            missingIds.forEach(mId => {
                const found = allPhotos.find(p => mId.endsWith(p.student_id) || p.student_id.endsWith(mId));
                if (found) {
                    photoMap[mId] = found.photo_data;
                }
            });
        }

        res.json({ success: true, photos: photoMap });
    } catch (err) {
        console.error('[StudentPhotos Batch] ERROR:', err);
        res.status(500).json({ error: 'Failed to retrieve batch photos', details: err.message });
    }
});

app.delete('/api/student-photo/:studentId', async (req, res) => {
    try {
        const studentId = String(req.params.studentId || '').trim();
        const year = req.query.academicYear || req.body?.academicYear || '2026';
        if (!studentId) return res.status(400).json({ error: 'studentId is required' });

        const pool = await connectToDb(year);
        await pool.rawPool.query('DELETE FROM student_photos WHERE student_id = ?', [studentId]);

        res.json({ success: true, message: 'Photo deleted successfully' });
    } catch (err) {
        console.error('[StudentPhoto DELETE] ERROR:', err);
        res.status(500).json({ error: 'Failed to delete photo', details: err.message });
    }
});

// ==========================================
// INTERNAL ERROR ANALYSIS - STUDENT LOOKUP & EXCEL SAVE
// ==========================================
app.post('/api/internal-error/lookup-students', async (req, res) => {
    try {
        const { studentIds, academicYear, campus, stream, test } = req.body;
        const year = academicYear || '2026';

        if (!Array.isArray(studentIds) || studentIds.length === 0) {
            return res.json({ success: true, students: {} });
        }

        const cleanIds = [...new Set(studentIds.map(id => String(id).trim()).filter(Boolean))];
        if (cleanIds.length === 0) {
            return res.json({ success: true, students: {} });
        }

        const pool = await connectToDb(year);
        const studentMap = {};

        // Query ERP_ERROR_COUNTS and MEDICAL_RESULT
        const [erpRows] = await pool.rawPool.query(`
            SELECT STUD_ID, Student_Name, Branch as Campus, Stream, Custom_Heading
            FROM ERP_ERROR_COUNTS
            WHERE STUD_ID IN (?) 
               OR SUBSTRING(STUD_ID, -7) IN (?)
               OR SUBSTRING(STUD_ID, -6) IN (?)
        `, [cleanIds, cleanIds, cleanIds]).catch(e => {
            console.warn('[InternalError] ERP query error:', e.message);
            return [[]];
        });

        const [medRows] = await pool.rawPool.query(`
            SELECT STUD_ID, NAME_OF_THE_STUDENT as Student_Name, CAMPUS_NAME as Campus, Stream, Custom_Heading
            FROM MEDICAL_RESULT
            WHERE STUD_ID IN (?) 
               OR SUBSTRING(STUD_ID, -7) IN (?)
               OR SUBSTRING(STUD_ID, -6) IN (?)
        `, [cleanIds, cleanIds, cleanIds]).catch(e => {
            console.warn('[InternalError] Med query error:', e.message);
            return [[]];
        });

        const allCandidates = [...(erpRows || []), ...(medRows || [])];

        cleanIds.forEach(roll => {
            let matching = allCandidates.filter(c => c.STUD_ID === roll || (c.STUD_ID && c.STUD_ID.endsWith(roll)));
            if (matching.length === 0) {
                matching = allCandidates.filter(c => c.STUD_ID && roll.endsWith(c.STUD_ID));
            }

            if (matching.length > 0) {
                let chosen = matching[0];
                if (campus) {
                    const campusMatch = matching.find(c => 
                        c.Campus && c.Campus.trim().toUpperCase() === campus.trim().toUpperCase()
                    );
                    if (campusMatch) chosen = campusMatch;
                }
                studentMap[roll] = {
                    name: chosen.Student_Name || '',
                    section: chosen.Custom_Heading || chosen.Stream || chosen.Campus || '',
                    campus: chosen.Campus || '',
                    stream: chosen.Stream || ''
                };
            }
        });

        res.json({ success: true, students: studentMap });
    } catch (err) {
        console.error('[InternalError Lookup] ERROR:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Endpoint to save generated excel directly into the 'Internal Error Extraction' directory
app.post('/api/internal-error/save-excel', async (req, res) => {
    try {
        const { filename, fileBase64 } = req.body;
        if (!filename || !fileBase64) {
            return res.status(400).json({ success: false, error: 'filename and fileBase64 are required' });
        }

        const safeFilename = path.basename(filename);
        const targetDir = path.join(__dirname, '..', 'Internal Error Extraction');
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }

        const targetPath = path.join(targetDir, safeFilename);
        const buffer = Buffer.from(fileBase64, 'base64');
        fs.writeFileSync(targetPath, buffer);

        console.log(`[InternalError] Saved file successfully to ${targetPath}`);
        res.json({ success: true, path: targetPath, filename: safeFilename });
    } catch (err) {
        console.error('[InternalError Save] ERROR:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// -------------------------------------------------------------
// CUSTOM PROGRESS REPORT APIs (TiDB Persistence & Student Lookup)
// -------------------------------------------------------------

// Bulk save custom progress report student records to TiDB
app.post('/api/custom-progress/bulk-save', async (req, res) => {
    try {
        const { students, streamMaxMarks, academicYear = '2026' } = req.body;
        if (!students || !Array.isArray(students) || students.length === 0) {
            return res.status(400).json({ success: false, error: 'No students provided for saving' });
        }

        const pool = await connectToDb(academicYear);
        const maxMarksJson = streamMaxMarks ? JSON.stringify(streamMaxMarks) : null;

        // Process in batches of 50 to prevent packet size limits
        const batchSize = 50;
        let savedCount = 0;

        for (let i = 0; i < students.length; i += batchSize) {
            const chunk = students.slice(i, i + batchSize);
            const values = [];
            const placeholders = chunk.map(s => {
                const sid = String(s.id || s.studId || '').trim();
                const sname = String(s.name || s.studName || sid).trim();
                const campus = String(s.campus || '').trim();
                const section = String(s.section || '').trim();
                const stream = String(s.stream || '').trim();
                const testsJson = JSON.stringify(s.streamTests || {});
                const avgsJson = JSON.stringify(s.streamAverages || {});
                const attJson = s.attendance ? JSON.stringify(s.attendance) : null;

                values.push(sid, sname, campus, section, stream, testsJson, avgsJson, attJson, maxMarksJson, academicYear);
                return '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
            }).join(', ');

            const sql = `
                INSERT INTO CUSTOM_PROGRESS_STUDENTS 
                (student_id, student_name, campus, section, stream, stream_tests, stream_averages, attendance, stream_max_marks, academic_year)
                VALUES ${placeholders}
                ON DUPLICATE KEY UPDATE 
                    student_name = VALUES(student_name),
                    campus = VALUES(campus),
                    section = VALUES(section),
                    stream = VALUES(stream),
                    stream_tests = VALUES(stream_tests),
                    stream_averages = VALUES(stream_averages),
                    attendance = VALUES(attendance),
                    stream_max_marks = VALUES(stream_max_marks),
                    updated_at = CURRENT_TIMESTAMP
            `;

            await pool.rawPool.query(sql, values);
            savedCount += chunk.length;
        }

        console.log(`[CustomProgress] Saved ${savedCount} student records to TiDB (${academicYear})`);
        res.json({ success: true, count: savedCount, message: `Successfully saved ${savedCount} students to TiDB` });
    } catch (err) {
        console.error('[CustomProgress BulkSave] ERROR:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Lookup individual student by ID from TiDB (CUSTOM_PROGRESS_STUDENTS or fallback to MEDICAL_RESULT)
app.get('/api/custom-progress/student/:studentId', async (req, res) => {
    try {
        const { studentId } = req.params;
        const academicYear = req.query.academicYear || '2026';
        if (!studentId) {
            return res.status(400).json({ success: false, error: 'Student ID is required' });
        }

        const pool = await connectToDb(academicYear);
        const trimmedId = String(studentId).trim();

        // 1. First check CUSTOM_PROGRESS_STUDENTS table
        const [rows] = await pool.rawPool.query(
            'SELECT * FROM CUSTOM_PROGRESS_STUDENTS WHERE student_id = ? AND academic_year = ? LIMIT 1',
            [trimmedId, academicYear]
        );

        if (rows && rows.length > 0) {
            const row = rows[0];
            let streamTests = {};
            let streamAverages = {};
            let attendance = null;
            let streamMaxMarks = null;

            try { streamTests = JSON.parse(row.stream_tests || '{}'); } catch (e) { }
            try { streamAverages = JSON.parse(row.stream_averages || '{}'); } catch (e) { }
            try { if (row.attendance) attendance = JSON.parse(row.attendance); } catch (e) { }
            try { if (row.stream_max_marks) streamMaxMarks = JSON.parse(row.stream_max_marks); } catch (e) { }

            const student = {
                id: row.student_id,
                name: row.student_name,
                campus: row.campus,
                section: row.section,
                stream: row.stream,
                streamTests,
                streamAverages,
                attendance,
                streamMaxMarks
            };

            return res.json({ success: true, source: 'CUSTOM_PROGRESS', student, streamMaxMarks });
        }

        // 2. Fallback: Search in MEDICAL_RESULT in TiDB
        const [medRows] = await pool.rawPool.query(
            `SELECT Test, DATE, Tot_720, Botany, Zoology, Physics, Chemistry, NAME_OF_THE_STUDENT, CAMPUS_NAME, Stream, STUD_ID
             FROM MEDICAL_RESULT 
             WHERE STUD_ID = ? 
             ORDER BY STR_TO_DATE(REPLACE(DATE, '/', '-'), '%d-%m-%Y') ASC`,
            [trimmedId]
        );

        if (medRows && medRows.length > 0) {
            const first = medRows[0];
            const tests = medRows.map(r => {
                const bot = r.Botany;
                const zoo = r.Zoology;
                const phy = r.Physics;
                const chem = r.Chemistry;
                const tot = r.Tot_720;

                const isAbsent = (val) => val === 'AB' || val === 'A' || val === 'Absent' || val === '-' || val === null || val === undefined;
                const allAbsent = isAbsent(bot) && isAbsent(zoo) && isAbsent(phy) && isAbsent(chem);

                return {
                    testName: r.Test || 'Grand Test',
                    date: r.DATE || '',
                    total: allAbsent ? '-' : (tot || 0),
                    marks: {
                        BOTANY: isAbsent(bot) ? 'AB' : (!isNaN(Number(bot)) ? Number(bot) : bot),
                        ZOOLOGY: isAbsent(zoo) ? 'AB' : (!isNaN(Number(zoo)) ? Number(zoo) : zoo),
                        PHYSICS: isAbsent(phy) ? 'AB' : (!isNaN(Number(phy)) ? Number(phy) : phy),
                        CHEMISTRY: isAbsent(chem) ? 'AB' : (!isNaN(Number(chem)) ? Number(chem) : chem)
                    },
                    isAB: allAbsent
                };
            });

            // Calculate stream averages
            const attended = tests.filter(t => !t.isAB);
            const count = attended.length;
            const avgTot = count > 0 ? Math.round(attended.reduce((a, b) => a + (Number(b.total) || 0), 0) / count) : '-';

            const subs = ['BOTANY', 'ZOOLOGY', 'PHYSICS', 'CHEMISTRY'];
            const subjectAverages = {};
            subs.forEach(s => {
                const valid = attended.map(t => Number(t.marks?.[s])).filter(n => !isNaN(n));
                subjectAverages[s] = valid.length > 0 ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : '-';
            });

            const student = {
                id: String(first.STUD_ID),
                name: first.NAME_OF_THE_STUDENT || 'Student',
                campus: first.CAMPUS_NAME || 'Campus',
                section: '',
                stream: first.Stream || 'Medical (NEET)',
                streamTests: {
                    MEDICAL: tests
                },
                streamAverages: {
                    MEDICAL: {
                        avgTotal: avgTot,
                        subjectAverages,
                        subjects: subs
                    }
                },
                attendance: null
            };

            const streamMaxMarks = {
                MEDICAL: { BOTANY: 180, ZOOLOGY: 180, PHYSICS: 180, CHEMISTRY: 180 }
            };

            return res.json({ success: true, source: 'MEDICAL_RESULT', student, streamMaxMarks });
        }

        return res.status(404).json({ success: false, error: `Student ID "${studentId}" not found in TiDB database` });
    } catch (err) {
        console.error('[CustomProgress Student Lookup] ERROR:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Search suggestions for student ID or student name
app.get('/api/custom-progress/search', async (req, res) => {
    try {
        const query = String(req.query.q || '').trim();
        const academicYear = req.query.academicYear || '2026';
        if (!query) return res.json({ success: true, results: [] });

        const pool = await connectToDb(academicYear);
        const searchPattern = `%${query}%`;

        const [rows] = await pool.rawPool.query(
            `SELECT student_id, student_name, campus, section, stream 
             FROM CUSTOM_PROGRESS_STUDENTS 
             WHERE academic_year = ? AND (student_id LIKE ? OR student_name LIKE ?) 
             LIMIT 10`,
            [academicYear, searchPattern, searchPattern]
        );

        let results = rows.map(r => ({
            id: r.student_id,
            name: r.student_name,
            campus: r.campus,
            section: r.section,
            stream: r.stream,
            source: 'CUSTOM_PROGRESS'
        }));

        if (results.length < 5) {
            const [medRows] = await pool.rawPool.query(
                `SELECT DISTINCT STUD_ID, NAME_OF_THE_STUDENT, CAMPUS_NAME, Stream 
                 FROM MEDICAL_RESULT 
                 WHERE STUD_ID LIKE ? OR NAME_OF_THE_STUDENT LIKE ? 
                 LIMIT ?`,
                [searchPattern, searchPattern, 10 - results.length]
            );

            medRows.forEach(r => {
                const sid = String(r.STUD_ID);
                if (!results.some(existing => existing.id === sid)) {
                    results.push({
                        id: sid,
                        name: r.NAME_OF_THE_STUDENT,
                        campus: r.CAMPUS_NAME,
                        section: '',
                        stream: r.Stream || 'Medical (NEET)',
                        source: 'MEDICAL_RESULT'
                    });
                }
            });
        }

        res.json({ success: true, results });
    } catch (err) {
        console.error('[CustomProgress Search] ERROR:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// SERVE REACT APP FOR ANY OTHER ROUTE
// app.get('*', (req, res) => {
//     res.sendFile(path.join(__dirname, '../client/dist/index.html'));
// });

// One-Time Startup DB Connection Test
(async () => {
    try {
        console.log("----------------------------------------");
        console.log("STARTUP: Testing Database Connections...");
        await connectToDb('2026');
        console.log("STARTUP: 2026 Database Connection Verified! ✅");
        await connectToDb('2025');
        console.log("STARTUP: 2025 Database Connection Verified! ✅");
        console.log("----------------------------------------");
    } catch (err) {
        console.error("STARTUP: Database Connection FAILED! ❌");
        console.error(err);
    }
})();

const server = app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});

// CRITICAL: Set timeouts to 10 minutes to prevent Network Errors during large binary uploads
server.timeout = 600000;
server.keepAliveTimeout = 601000;
server.headersTimeout = 602000;

server.on('error', (err) => {
    console.error("SERVER ERROR:", err);
    fs.appendFileSync('crash.log', `[${new Date().toISOString()}] SERVER ERROR: ${err.stack}\n`);
});

process.on('uncaughtException', (err) => {
    console.error("UNCAUGHT EXCEPTION:", err);
    fs.appendFileSync('crash.log', `[${new Date().toISOString()}] UNCAUGHT EXCEPTION: ${err.stack}\n`);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error("UNHANDLED REJECTION:", reason);
    fs.appendFileSync('crash.log', `[${new Date().toISOString()}] UNHANDLED REJECTION: ${reason}\n`);
});

// --- RENDER KEEP-ALIVE & AUTO-RECTIFY SYSTEM ---
// Render free tier services sleep after 15 mins. UptimeRobot checks every 5 mins.
// This loop ensures the server stays awake and satisfies the health check.
const BACKEND_URL = process.env.RENDER_EXTERNAL_URL || 'https://neet-backend-3oxu.onrender.com';

setInterval(() => {
    try {
        const pingUrl = `${BACKEND_URL}/api/health`;
        const client = pingUrl.startsWith('https') ? https : require('http');
        
        client.get(pingUrl, (res) => {
            if (res.statusCode === 200) {
                console.log(`[Stability] Keep-Alive Successful: ${new Date().toLocaleTimeString()} ✅`);
            } else {
                console.warn(`[Stability] Keep-Alive Warning: Status ${res.statusCode} ⚠️`);
            }
        }).on('error', (err) => {
            console.error(`[Stability] Self-Ping Failed: ${err.message} ❌`);
        });
    } catch (e) { }
}, 5 * 60 * 1000); // Ping every 5 minutes to match UptimeRobot
