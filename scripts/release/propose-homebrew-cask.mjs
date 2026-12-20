// Run on the release Mac after both uploads. --check verifies the public copies without writing to GitHub.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {updateCask} from './update-homebrew-cask.mjs';

const owner = 'robzilla1738';
const repo = `repos/${owner}/aux-browser`;
const path = 'packaging/homebrew/Casks/aux.rb';

function ownerApi() {
  // Select the stored owner login without changing the active account or using a workflow token.
  const env = {...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1'};
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  delete env.GH_DEBUG;
  env.GH_TOKEN = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com', '--user', owner],
    {env, encoding: 'utf8'}).trim();
  return (endpoint, body) => {
    const args = ['api', '--hostname', 'github.com', endpoint];
    if (body) args.push('--method', 'POST', '--input', '-');
    return JSON.parse(execFileSync('gh', args, {env, encoding: 'utf8', input: JSON.stringify(body)}));
  };
}

async function verifyDownload(release, api, download) {
  const {version, build, url} = release;
  const name = `Aux-${version}-${build}.dmg`;
  const tag = `v${version}-${build}`;
  if (url !== `https://withaux.com/downloads/${name}`) throw new Error('Expected the production DMG URL');
  const published = api(`${repo}/releases/tags/${tag}`);
  const dmg = published.assets.find(asset => asset.name === name);
  const digest = release.sha256.toLowerCase();
  if (published.draft || !published.published_at || published.tag_name !== tag ||
      dmg?.state !== 'uploaded' || dmg.digest !== `sha256:${digest}`) {
    throw new Error(`Expected the published ${tag} release with the matching DMG digest`);
  }
  const response = await download(url, {redirect: 'error', signal: AbortSignal.timeout(600_000)});
  if (!response.ok) throw new Error(`DMG download failed with HTTP ${response.status}`);
  const hash = createHash('sha256');
  for await (const chunk of response.body) hash.update(chunk);
  if (hash.digest('hex') !== digest) throw new Error('The public DMG checksum differs from the release');
}

function readCask(api, sha) {
  const file = api(`${repo}/contents/${path}?ref=${sha}`);
  if (file.encoding !== 'base64' || file.type !== 'file') throw new Error('Expected a regular cask file');
  return Buffer.from(file.content, 'base64').toString('utf8');
}

export async function proposeCask(release, {api, download = fetch, check = false}) {
  const user = api('user');
  if (user.login !== owner) throw new Error(`Expected the ${owner} GitHub account`);
  const main = api(`${repo}/commits/main?per_page=1`);
  const current = readCask(api, main.sha);
  const content = updateCask(current, release);
  await verifyDownload(release, api, download);
  if (current === content) return 'Homebrew already matches the published release';
  const build = release.build;
  const previous = /^\s*version "(?:\d+\.){2}\d+,(\d+)"\s*$/m.exec(current);
  if (!previous || BigInt(previous[1]) >= BigInt(build)) throw new Error('Expected a newer build than the current cask');

  const branch = `release/cask-${build}`;
  const pulls = api(`${repo}/pulls?state=all&base=main&head=${owner}:${branch}`);
  const ref = `refs/heads/${branch}`;
  const existing = api(`${repo}/git/matching-refs/heads/${branch}`).find(row => row.ref === ref);
  if (existing) {
    // A previous run may have created the branch and stopped before opening the PR.
    const head = existing.object.sha;
    const diff = api(`${repo}/compare/${main.sha}...${head}`);
    if (diff.ahead_by !== 1 || diff.files.length !== 1 || diff.files[0].filename !== path ||
        diff.files[0].status !== 'modified' || readCask(api, head) !== content) {
      throw new Error(`Review conflicting changes on ${branch}`);
    }
    const open = pulls.find(pr => pr.state === 'open' && pr.head.sha === head);
    if (open) return open.html_url;
  }
  if (pulls.length) throw new Error(`Review the previous pull request for ${branch}`);
  if (check) return `Verified build ${build}. Ready to propose ${branch}`;

  const title = `Point the Homebrew cask at Aux build ${build}`;
  if (!existing) {
    const tree = api(`${repo}/git/trees`, {base_tree: main.commit.tree.sha, tree: [{path, mode: '100644', type: 'blob', content}]});
    const author = {name: owner, email: `${user.id}+${owner}@users.noreply.github.com`};
    const commit = api(`${repo}/git/commits`, {message: title, tree: tree.sha, parents: [main.sha], author, committer: author});
    api(`${repo}/git/refs`, {ref, sha: commit.sha});
  }
  return api(`${repo}/pulls`, {head: branch, base: 'main', title,
    body: `Verified the [DMG](${release.url}) against the GitHub release and the package SHA-256.`}).html_url;
}

if (import.meta.main) {
  const {positionals, values} = parseArgs({allowPositionals: true, options: {check: {type: 'boolean'}}});
  if (positionals.length !== 1) throw new Error('Usage: propose-homebrew-cask.mjs <latest.json> [--check]');
  const release = JSON.parse(readFileSync(positionals[0], 'utf8'));
  console.log(await proposeCask(release, {api: ownerApi(), check: values.check}));
}
