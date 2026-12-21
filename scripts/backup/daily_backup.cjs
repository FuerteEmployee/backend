// Daily full backup of the database: one gzipped EJSON-lines file per collection.
//
// READ-ONLY towards the database. Streams every collection with a cursor, so
// memory stays small however big a collection grows (the old one-off export
// loaded each collection whole). Writes a manifest with each collection's
// document count and indexes, then checks every file back against it.
//
// Run by scripts/backup/daily_backup.sh from cron. Needs:
//   BACKUP_MONGO_URI  the database to copy (never printed)
//   BACKUP_OUT        the folder to write (must not exist yet)
//   BACKUP_NODE_MODULES  a node_modules folder holding the `mongodb` driver
//
// Restore: scripts/backup/restore_backup.cjs (reads these same files).
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

const modules = process.env.BACKUP_NODE_MODULES;
if (!modules) throw new Error('BACKUP_NODE_MODULES not set');
const { MongoClient, BSON } = require(path.join(modules, 'mongodb'));
const { EJSON } = BSON;
require('dns').setServers(['8.8.8.8', '1.1.1.1']);

async function exportCollection(db, name, file) {
    let count = 0;
    const cursor = db.collection(name).find({}).sort({ _id: 1 }).batchSize(500);
    async function* lines() {
        for await (const doc of cursor) {
            count += 1;
            yield EJSON.stringify(doc, { relaxed: false }) + '\n';
        }
    }
    await pipeline(Readable.from(lines()), zlib.createGzip({ level: 6 }), fs.createWriteStream(file));
    return count;
}

async function countLines(file) {
    let n = 0;
    const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) if (line) n += 1;
    return n;
}

(async () => {
    const uri = process.env.BACKUP_MONGO_URI;
    const outDir = process.env.BACKUP_OUT;
    if (!uri) throw new Error('BACKUP_MONGO_URI not set');
    if (!outDir) throw new Error('BACKUP_OUT not set');
    if (fs.existsSync(outDir)) throw new Error(`${outDir} already exists`);
    fs.mkdirSync(outDir, { recursive: true });

    const started = Date.now();
    const client = new MongoClient(uri, { readPreference: 'secondaryPreferred' });
    await client.connect();
    try {
        const db = client.db();
        const names = (await db.listCollections({}, { nameOnly: true }).toArray())
            .filter((c) => c.type !== 'view' && !c.name.startsWith('system.'))
            .map((c) => c.name)
            .sort();
        const collections = {};
        for (const name of names) {
            const file = path.join(outDir, `${name}.ejson.gz`);
            const count = await exportCollection(db, name, file);
            collections[name] = { count, indexes: await db.collection(name).indexes() };
        }
        // Check what was written, not what we think we wrote.
        const problems = [];
        for (const name of names) {
            const n = await countLines(path.join(outDir, `${name}.ejson.gz`));
            if (n !== collections[name].count) problems.push(`${name}: file ${n}, exported ${collections[name].count}`);
        }
        const total = Object.values(collections).reduce((s, c) => s + c.count, 0);
        fs.writeFileSync(path.join(outDir, '_manifest.json'), JSON.stringify({
            exportedAt: new Date().toISOString(),
            database: db.databaseName,
            seconds: Math.round((Date.now() - started) / 1000),
            totalDocuments: total,
            problems,
            collections,
        }, null, 1));
        if (problems.length) throw new Error(`verify failed: ${problems.join('; ')}`);
        console.log(`ok ${names.length} collections, ${total} documents, ${Math.round((Date.now() - started) / 1000)}s`);
    } finally {
        await client.close();
    }
})().catch((e) => {
    console.error('ERROR', e.message);
    process.exit(1);
});
