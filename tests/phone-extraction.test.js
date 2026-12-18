const test = require('node:test');
const assert = require('node:assert');
const { extractPhone, extractPhones } = require('../facebook-processor');

test('lit les numéros béninois dans tous les formats et les normalise en 01XXXXXXXX', () => {
  assert.strictEqual(extractPhone('90 63 39 69 pour tout vos besoins'), '0190633969');
  assert.strictEqual(extractPhone('Visite 3000f 54728492'), '0154728492');
  assert.strictEqual(extractPhone('☎𝟎𝟏 𝟗𝟓 𝟏𝟕 𝟔𝟔 𝟑𝟔☎'), '0195176636');
  assert.strictEqual(extractPhone('Tel+:00229+01+97+73+73+30+appel'), '0197737330');
  assert.strictEqual(extractPhone('WhatsApp et Appelle+0196778187'), '0196778187');
  assert.strictEqual(extractPhone('+229 01 96 47 37 21 appel'), '0196473721');
  assert.strictEqual(extractPhone('0190780657'), '0190780657');
});

test('sépare deux numéros collés et ignore les montants', () => {
  assert.deepStrictEqual(extractPhones('01 95 14 86 53 01 65 12 79 92'), ['0195148653', '0165127992']);
  assert.strictEqual(extractPhone('Prix : 65 000 000F'), null);
  assert.strictEqual(extractPhone('loyer : 90000000'), null);
});

test('ne tronque plus un numéro camerounais à 9 chiffres en faux numéro béninois', () => {
  assert.strictEqual(extractPhone('Téléphone whatsap et appel : 699321543'), null);
});
