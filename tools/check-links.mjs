import fs from 'node:fs';
import path from 'node:path';
import { fromHtml } from 'hast-util-from-html';
import { visit } from 'unist-util-visit';

export function checkLinks(directory, site) {
  const files = new Set(fs.readdirSync(directory, { recursive: true })
    .filter(name => fs.statSync(path.join(directory, name)).isFile())
    .map(name => name.split(path.sep).join('/')));
  const anchors = new Map();
  const links = [];

  for (const file of files) {
    if (!file.endsWith('.html')) continue;

    const page = new URL(file, site);
    const ids = new Set();
    anchors.set(file, ids);
    const html = fs.readFileSync(path.join(directory, file), 'utf8');
    visit(fromHtml(html), 'element', ({ tagName, properties }) => {
      if (properties.id) ids.add(properties.id);
      if (tagName !== 'a' || !properties.href) return;

      const target = new URL(properties.href, page);
      if (target.origin === page.origin) links.push({ file, target });
    });
  }

  const broken = new Set();
  for (const { file, target } of links) {
    const name = decodeURIComponent(target.pathname).slice(1);
    const index = path.posix.join(name, 'index.html');
    const destination = files.has(index) ? index : name;
    const fragment = decodeURIComponent(target.hash.slice(1));
    const ids = anchors.get(destination);
    if (!files.has(destination) || (fragment && ids && !ids.has(fragment))) {
      broken.add(`${file} → /${name}${target.hash}`);
    }
  }

  if (broken.size) throw new Error(`站内链接失效（${broken.size} 处）\n${[...broken].join('\n')}`);
  console.log(`已检查 ${anchors.size} 个页面的 ${links.length} 个站内链接`);
}
