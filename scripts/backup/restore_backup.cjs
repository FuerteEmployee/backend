// Restore a daily backup (made by daily_backup.cjs) into a database.
//
// Safe by default: it only ever writes into a database that is EMPTY for the
// collections being restored, so it cannot overwrite live data by accident.
// The normal use is to restore into a new database (e.g. botdb_restore_1217),
// look at what you need, and copy back only that.
//
//   tar -xf prod-db-20261218-200000.tar          # gives folder prod-db-20261218-200000/
//   RESTORE_MONGO_URI='mongodb+srv://.../botdb_restore_1218?...' \
//   BACKUP_NODE_MODULES=~/backend-v2/node_modules \
//   node restore_backup.cjs prod-db-20261218-200000 [collection ...]
//
// The database name in RESTORE_MONGO_URI is where it goes. Without collection
// names every collection is restored. Indexes from the manifest are rebuilt.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');

const modules = process.env.BACKUP_NODE_MODULES;
if (!modules) throw new Error('BACKUP_NODE_MODULES not set');
const { MongoClient, BSON } = require(path.join(modules, 'mongodb'));
const { EJSON } = BSON;
require('dns').setServers(['8.8.8.8', '1.1.1.1']);

(async () => {
    const [dir, ...only] = process.argv.slice(2);
    const uri = process.env.RESTORE_MONGO_URI;
    if (!dir || !uri) throw new Error('usage: RESTORE_MONGO_URI=... node restore_backup.cjs <backup folder> [collection ...]');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, '_manifest.json'), 'utf8'));
    const names = only.length ? only : Object.keys(manifest.collections);

    const client = new MongoClient(uri);
    await client.connect();
    try {
        const db = client.db();
        for (const name of names) {
            if (!manifest.collections[name]) throw new Error(`${name} is not in this backup`);
            if (await db.collection(name).estimatedDocumentCount()) {
                throw new Error(`${db.databaseName}.${name} is not empty; refusing to restore over existing data`);
            }
        }
        for (const name of names) {
            const rl = readline.createInterface({
                input: fs.createReadStream(path.join(dir, `${name}.ejson.gz`)).pipe(zlib.createGunzip()),
                crlfDelay: Infinity,
            });
            let batch = [];
            let n = 0;
            for await (const line of rl) {
                if (!line) continue;
                batch.push(EJSON.parse(line, { relaxed: false }));
                if (batch.length === 500) { await db.collection(name).insertMany(batch, { ordered: true }); n += batch.length; batch = []; }
            }
            if (batch.length) { await db.collection(name).insertMany(batch, { ordered: true }); n += batch.length; }
            for (const ix of manifest.collections[name].indexes || []) {
                if (ix.name === '_id_') continue;
                const { key, v, ns, ...opts } = ix;
                try { await db.collection(name).createIndex(key, opts); } catch (e) { console.warn(`  index ${name}.${ix.name}: ${e.message}`); }
            }
            const expected = manifest.collections[name].count;
            console.log(`${name}: ${n}${n === expected ? '' : ` (backup says ${expected})`}`);
        }
        console.log(`restored into ${db.databaseName}`);
    } finally {
        await client.close();
    }
})().catch((e) => {
    console.error('ERROR', e.message);
    process.exit(1);
});
