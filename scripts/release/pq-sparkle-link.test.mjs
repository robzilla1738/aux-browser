import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {preparePqSparkle} from './pq-sparkle-prepare.mjs';
import {planPqSparkleLink} from './pq-sparkle-link.mjs';

test('source-only Sparkle link plan pins both inputs and disables signing',
  {skip: !process.env.AUX_SPARKLE_SOURCE || !process.env.AUX_PQ_BORINGSSL_SOURCE}, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'aux-pq-sparkle-link-plan-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const roots = join(directory, 'roots.json');
    const prepared = join(directory, 'prepared');
    const work = join(directory, 'work');
    const {publicKey} = generateKeyPairSync('ml-dsa-65');
    writeFileSync(roots, JSON.stringify({format: 'aux-pq-release-roots-v1',
      generation: 1, kind: 'mac', channel: 'stable', minimumSequence: 760,
      minimumBuild: 760, minimumEpoch: 1, roots: [{id: 'fixture-root', epoch: 1,
        fromSequence: 760, throughSequence: null,
        spki: publicKey.export({format: 'der', type: 'spki'}).toString('base64')}]}));
    await preparePqSparkle(process.env.AUX_SPARKLE_SOURCE, prepared, roots);
    const options = {prepared, roots, boringSslSource: process.env.AUX_PQ_BORINGSSL_SOURCE, work, team: 'ABCDE12345'};
    const plan = await planPqSparkleLink(options);
    assert.equal(plan.commands.length, 4);
    assert.ok(plan.commands[0].includes('--no-hardlinks'));
    assert.ok(plan.commands[1].includes('-DCMAKE_OSX_DEPLOYMENT_TARGET=15.0'));
    for (const language of ['C', 'CXX']) {
      const map = `-ffile-prefix-map=${JSON.stringify(plan.paths.sourceClone)}=boringssl`;
      assert.ok(plan.commands[1].includes(`-DCMAKE_${language}_FLAGS=${map}`));
    }
    assert.ok(plan.commands[2].includes('crypto'));
    assert.ok(plan.commands[3].includes('CODE_SIGNING_ALLOWED=NO'));
    assert.ok(plan.commands[3].includes('OTHER_CFLAGS=$(inherited) -DAUX_SIGNING_TEAM=\\"ABCDE12345\\"'));
    await assert.rejects(planPqSparkleLink({...options, team: undefined}), /signing team/);
    assert.ok(plan.commands[3].includes('MACOSX_DEPLOYMENT_TARGET=15.0'));
    assert.ok(plan.commands[3].includes(`AUX_PQ_BORINGSSL_CRYPTO=${plan.paths.crypto}`));
    await assert.rejects(planPqSparkleLink({...options, boringSslSource: prepared}),
      /BoringSSL source must be clean and publisher pinned/);
    const unexpected = join(prepared, 'unexpected.txt');
    writeFileSync(unexpected, 'unexpected build input');
    await assert.rejects(planPqSparkleLink(options), /outside its preparation receipt/);
    rmSync(unexpected);
    mkdirSync(work);
    await assert.rejects(planPqSparkleLink(options), /separate new directory/);
    const otherWork = join(directory, 'other-work');
    const header = join(prepared, 'AuxPqReleaseTrust.h');
    writeFileSync(header, `${readFileSync(header, 'utf8')}\n`);
    await assert.rejects(planPqSparkleLink({...options, work: otherWork}),
      /prepared file changed/);
  });
