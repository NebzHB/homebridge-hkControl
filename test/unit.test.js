'use strict';
const test = require('node:test');
const assert = require('node:assert');
const B = require('../lib/hapBuilder');
const {DaemonClient} = require('../lib/daemonClient');

const silentLog = {debug() {}, info() {}, warn() {}, error() {}};

test('expandUUID : UUID courts HAP et UUID complets', () => {
	assert.strictEqual(B.expandUUID('25'), '00000025-0000-1000-8000-0026BB765291');
	assert.strictEqual(B.expandUUID('3e'), '0000003E-0000-1000-8000-0026BB765291');
	assert.strictEqual(B.expandUUID('e863f10d-079e-48ff-8f27-9c2605a29f52'), 'E863F10D-079E-48FF-8F27-9C2605A29F52');
});

test('charProps : recopie et renommage des métadonnées HAP', () => {
	const props = B.charProps({format: 'uint8', perms: ['pr', 'pw', 'ev', 'xx'], minValue: 0, maxValue: 3, 'valid-values': [0, 1, 3], unit: 'percentage'});
	assert.deepStrictEqual(props, {format: 'uint8', perms: ['pr', 'pw', 'ev'], minValue: 0, maxValue: 3, validValues: [0, 1, 3], unit: 'percentage'});
});

test('exclusions : wr, tlv8 en écriture, services caméra', () => {
	assert.ok(B.skipCharReason({format: 'tlv8', perms: ['pr', 'pw', 'wr']}));
	assert.ok(B.skipCharReason({format: 'tlv8', perms: ['pr', 'pw']}));
	assert.strictEqual(B.skipCharReason({format: 'tlv8', perms: ['pr']}), null);
	assert.strictEqual(B.skipCharReason({format: 'bool', perms: ['pr', 'pw', 'ev', 'tw']}), null);
	assert.ok(B.skipServiceReason({type: '110'}));
	assert.strictEqual(B.skipServiceReason({type: '43'}), null);
});

test('isBridgeInfoOnly : aid 1 d\'un pont ignoré', () => {
	assert.ok(B.isBridgeInfoOnly({aid: 1, services: [{type: '3E'}, {type: 'A2'}]}));
	assert.ok(!B.isBridgeInfoOnly({aid: 2, services: [{type: '3E'}, {type: '43'}]}));
});

test('accessoryName / sanitizeName', () => {
	const acc = {services: [{type: '3E', characteristics: [{type: '23', value: '  Lampe salon (1) ! '}]}]};
	assert.strictEqual(B.sanitizeName(B.accessoryName(acc, 'repli')), 'Lampe salon 1');
	assert.strictEqual(B.accessoryName({services: []}, 'repli'), 'repli');
	assert.strictEqual(B.sanitizeName('***'), 'hkControl');
});

test('SSE : parsing des messages, commentaires et hello', () => {
	const c = new DaemonClient({daemonUrl: 'http://x/api/v1', log: silentLog});
	const events = [];
	let hello = null;
	c.on('event', (e) => events.push(e));
	c.on('connected', (d) => {
		hello = d;
	});
	c.handleSseMessage(': keepalive');
	c.handleSseMessage('id: 1\nevent: hello\ndata: {"apiVersion":1}');
	c.handleSseMessage('id: 2\nevent: updateValue\ndata: {"id":"A","aid":1,"iid":10,"value":1}');
	c.handleSseMessage('event: updateValue\ndata: pas du json');
	assert.deepStrictEqual(hello, {apiVersion: 1});
	assert.deepStrictEqual(events, [{event: 'updateValue', data: {id: 'A', aid: 1, iid: 10, value: 1}}]);
	assert.strictEqual(c.lastEventId, '2');
});

test('démon : clé API en Bearer, 127.0.0.1, message clair si refusée', async () => {
	const http = require('node:http');
	const seen = [];
	let refuse = false;
	const server = http.createServer((req, res) => {
		seen.push({url: req.url, auth: req.headers.authorization});
		if (req.url === '/core/api/jeeApi.php') {
			let body = '';
			req.on('data', (d) => {
				body += d;
			});
			req.on('end', () => {
				const rpc = JSON.parse(body);
				res.end(JSON.stringify({jsonrpc: '2.0', id: rpc.id, result: {apiVersion: 1, daemonState: 'ok', port: server.address().port, basePath: '/api/v1'}}));
			});
			return;
		}
		res.statusCode = refuse ? 401 : 200;
		res.end(JSON.stringify(refuse ? {result: 'ko', msg: 'Unauthorized'} : {result: 'ok'}));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		// Jeedom joint par son adresse interne : le démon, lui, est appelé sur 127.0.0.1
		const c = new DaemonClient({jeedomUrl: 'http://localhost:' + server.address().port, apikey: 'cle123', log: silentLog});
		assert.strictEqual(await c.discover(), 'http://127.0.0.1:' + server.address().port + '/api/v1');
		assert.deepStrictEqual(await c.request('GET', '/info'), {result: 'ok'});
		assert.strictEqual(seen.at(-1).auth, 'Bearer cle123');
		assert.strictEqual(seen.at(-1).url, '/api/v1/info');
		assert.strictEqual(seen[0].auth, undefined); // la clé de getExternalApi reste dans le corps JSON-RPC
		refuse = true;
		await assert.rejects(c.request('GET', '/info'), (e) => e.httpStatus === 401 && /refuse la clé API/.test(e.message));
	} finally {
		server.close();
	}
});

test('lectures Maison sans événements : réponse immédiate, lecture groupée, une par minute', async () => {
	const {HkControlPlatform} = require('../lib/platform');
	const calls = [];
	const p = Object.create(HkControlPlatform.prototype);
	Object.assign(p, {
		online: true,
hkId: 'AA:BB',
bindings: new Map(),
readQueue: [],
readTimer: null,
		out: {debug() {}, state() {}},
		hap: {HapStatusError: class extends Error {}, HAPStatus: {SERVICE_COMMUNICATION_FAILURE: -70402}},
		client: {readCharacteristics: async (id, keys) => {
			calls.push(keys);
			await new Promise((r) => setTimeout(r, 100)); // accessoire lent
			return keys.map((k) => ({aid: Number(k.split('.')[0]), iid: Number(k.split('.')[1]), value: 7}));
		}},
	});
	const mk = (iid, value) => {
		const b = {key: '2.' + iid, label: 'c' + iid, format: 'int', aid: 2, iid, hasEvents: false, readable: true, value, characteristic: {updateValue() {}}};
		p.bindings.set(b.key, b);
		return b;
	};
	const a = mk(10, 1);
	const b = mk(11, 2);
	const c = mk(12, null);
	const t0 = Date.now();
	const [va, vb] = await Promise.all([p.handleGet(a), p.handleGet(b)]);
	assert.ok(Date.now() - t0 < 30, 'valeurs connues rendues sans attendre l\'accessoire');
	assert.deepStrictEqual([va, vb], [1, 2]);
	const vc = await p.handleGet(c); // jamais lue : attendue
	assert.strictEqual(vc, 7);
	assert.strictEqual(calls.length, 1, 'une seule requête pour les trois');
	assert.deepStrictEqual(calls[0].sort(), ['2.10', '2.11', '2.12']);
	assert.strictEqual(a.value, 7, 'valeur relue poussée');
	await p.handleGet(a); // relue il y a moins d'une minute : pas de nouvelle lecture
	await new Promise((r) => setTimeout(r, 80));
	assert.strictEqual(calls.length, 1);
});
