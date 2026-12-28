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

// lampe avec éclairage adaptatif natif (transitions 143/144/24B), telle que décrite par le démon
const nativeBulb = (extra = {}) => ({
	type: '43',
iid: 8,
primary: true,
	characteristics: [
		{type: '25', iid: 9, perms: ['pr', 'pw', 'ev'], format: 'bool', value: 0},
		{type: '8', iid: 10, perms: ['pr', 'pw', 'ev'], format: 'int', minValue: 0, maxValue: 100, unit: 'percentage', value: 40},
		{type: 'CE', iid: 11, perms: ['pr', 'pw', 'ev'], format: 'uint32', minValue: 153, maxValue: 454, value: 300},
		{type: '143', iid: 12, perms: ['pr', 'pw', 'wr'], format: 'tlv8'},
		{type: '144', iid: 13, perms: ['pr'], format: 'tlv8', value: 'AQ=='},
		{type: '24B', iid: 14, perms: ['pr', 'ev'], format: 'uint8', value: 0},
	],
	...extra,
});

test('éclairage adaptatif natif : détection et transitions jamais relayées', () => {
	const svc = nativeBulb();
	assert.ok(B.nativeAdaptiveLighting(svc));
	for (const c of svc.characteristics.filter((x) => ['143', '144', '24B'].includes(x.type))) {
		assert.ok(B.skipCharReason(c), c.type + ' ignorée');
	}
	const without = (type) => nativeBulb({characteristics: svc.characteristics.filter((c) => c.type !== type)});
	assert.ok(!B.nativeAdaptiveLighting(without('143')), 'sans 143');
	assert.ok(!B.nativeAdaptiveLighting(without('144')), 'sans 144');
	assert.ok(!B.nativeAdaptiveLighting(without('CE')), 'sans température de couleur');
	assert.ok(B.adaptiveLightingCapable(without('143')), 'non native mais compatible');
	assert.ok(!B.adaptiveLightingCapable(without('8')), 'sans luminosité');
	const roCt = nativeBulb({characteristics: svc.characteristics.map((c) => (c.type === 'CE' ? {...c, perms: ['pr', 'ev']} : c))});
	assert.ok(!B.nativeAdaptiveLighting(roCt), 'température en lecture seule');
	assert.ok(!B.adaptiveLightingCapable(roCt), 'température en lecture seule : pas compatible');
	assert.ok(!B.nativeAdaptiveLighting({...svc, type: '47'}), 'pas une lampe');
});

test('getDeviceOptions : réglages par aid, valeurs par défaut sans Jeedom ou si refusé', async () => {
	const fixed = new DaemonClient({daemonUrl: 'http://127.0.0.1:1/api/v1', log: silentLog});
	assert.deepStrictEqual(await fixed.getDeviceOptions('AA'), {});
	const c = new DaemonClient({jeedomUrl: 'http://jeedom', apikey: 'k', log: silentLog});
	const sent = [];
	c.jeedomRpc = async (method, params) => {
		sent.push([method, params]);
		return {accessories: {1: {adaptiveLighting: false}}};
	};
	assert.deepStrictEqual(await c.getDeviceOptions('AA'), {1: {adaptiveLighting: false}});
	assert.deepStrictEqual(sent, [['getDeviceOptions', {id: 'AA'}]]);
	c.jeedomRpc = async () => {
		throw new Error('Aucune demande'); // hkControl plus ancien
	};
	assert.deepStrictEqual(await c.getDeviceOptions('AA'), {});
});

// avec le vrai HAP-NodeJS quand il est installé (NODE_PATH vers un Homebridge 2), sinon ignoré
let hapNodejs = null;
try {
	hapNodejs = require('@homebridge/hap-nodejs');
} catch {
	hapNodejs = null;
}

test('éclairage adaptatif : proposé, retiré et remis en direct selon le réglage de l\'équipement', {skip: !hapNodejs && 'HAP-NodeJS absent'}, async () => {
	const hap = hapNodejs;
	const {HkControlPlatform} = require('../lib/platform');
	class FakePlatformAccessory extends hap.Accessory {
		constructor(name, uuid) {
			super(name, uuid);
			this.context = {};
		}
	}
	const logs = [];
	const writes = [];
	const p = Object.create(HkControlPlatform.prototype);
	Object.assign(p, {
		online: true,
		hkId: 'AA:BB',
		hap,
		api: {platformAccessory: FakePlatformAccessory, registerPlatformAccessories() {}, updatePlatformAccessories() {}, unregisterPlatformAccessories() {}},
		accessories: new Map(),
		bindings: new Map(),
		options: {},
		out: {debug() {}, notice: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m), state: (m) => logs.push('STATE ' + m)},
		client: {writeCharacteristics: async (id, w) => {
			writes.push(...w);
			return w.map((x) => ({aid: x.aid, iid: x.iid, status: 0}));
		}},
	});
	const T = [hap.Characteristic.SupportedCharacteristicValueTransitionConfiguration.UUID,
		hap.Characteristic.CharacteristicValueTransitionControl.UUID,
		hap.Characteristic.CharacteristicValueActiveTransitionCount.UUID];
	const device = {category: 5, name: 'Lampe', accessories: [{aid: 1, services: [nativeBulb()]}]};
	const bulb = () => [...p.accessories.values()][0].services.find((s) => s.UUID === B.UUID.LIGHTBULB);
	const hasTransitions = () => T.every((u) => bulb().characteristics.some((c) => c.UUID === u));
	const controllers = () => Object.keys([...p.accessories.values()][0].controllers);

	p.syncAccessories(device);
	assert.ok(hasTransitions(), 'transitions du contrôleur créées');
	assert.strictEqual(controllers().length, 1);
	assert.ok(!p.bindings.has('1.14'), 'compteur de transitions natif pas relayé');
	assert.ok(!logs.some((m) => m.startsWith('WARN')), logs.join('\n'));

	p.syncAccessories(device); // resynchronisation : rien ne bouge
	assert.ok(hasTransitions());
	assert.strictEqual(controllers().length, 1);

	// écriture du contrôleur : transmise à la lampe, pas annoncée comme un changement depuis Maison
	const ct = bulb().getCharacteristic(hap.Characteristic.ColorTemperature);
	await ct.handleSetRequest(250, undefined, {controller: {}});
	assert.deepStrictEqual(writes.pop(), {aid: 1, iid: 11, value: 250});
	assert.ok(!logs.some((m) => m.startsWith('STATE')));

	p.options = {1: {adaptiveLighting: false}};
	p.syncAccessories(device);
	assert.ok(T.every((u) => !bulb().characteristics.some((c) => c.UUID === u)), 'transitions retirées');
	assert.strictEqual(controllers().length, 0);

	p.options = {};
	p.syncAccessories(device);
	assert.ok(hasTransitions(), 'remis');
	assert.strictEqual(controllers().length, 1);

	// lampe sans éclairage adaptatif natif : seulement si activé dans l'équipement
	p.accessories.clear();
	const plain = nativeBulb();
	plain.characteristics = plain.characteristics.filter((c) => !['143', '144'].includes(c.type));
	const plainDevice = {category: 5, name: 'Lampe', accessories: [{aid: 1, services: [plain]}]};
	p.options = {};
	p.syncAccessories(plainDevice);
	assert.ok(T.every((u) => !bulb().characteristics.some((c) => c.UUID === u)), 'non native : pas par défaut');
	assert.strictEqual(controllers().length, 0);
	p.options = {1: {adaptiveLighting: true}};
	p.syncAccessories(plainDevice);
	assert.ok(hasTransitions(), 'non native activée dans l\'équipement');
	assert.strictEqual(controllers().length, 1);
	p.options = {1: {}};
	p.syncAccessories(plainDevice);
	assert.strictEqual(controllers().length, 0, 'réglage retiré : défaut (non native = non)');

	// lampe sans température de couleur : jamais, même activée
	p.accessories.clear();
	const dim = nativeBulb();
	dim.characteristics = dim.characteristics.filter((c) => c.type !== 'CE');
	p.options = {1: {adaptiveLighting: true}};
	p.syncAccessories({category: 5, name: 'Lampe', accessories: [{aid: 1, services: [dim]}]});
	assert.strictEqual(controllers().length, 0);
});
