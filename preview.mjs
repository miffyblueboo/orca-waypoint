import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { readOrca } from './src/read-orca.mjs';
import { summarize } from './src/summarize.mjs';

function preview() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      fixture: { type: 'string' },
      theme: { type: 'string', default: 'dark' },
      name: { type: 'string' },
    },
  });

  const [session] = positionals;
  if (positionals.length > 1 || Boolean(session) === Boolean(values.fixture) || !['dark', 'light'].includes(values.theme)) {
    throw new Error('用法：node preview.mjs <对话编号> 或 --fixture <模拟数据.json> [--theme dark|light] [--name 文件名]');
  }
  const name = values.name ?? (values.fixture ? basename(values.fixture, '.json') : session.replace(/^orca_session_id:/, ''));
  if (!/^[\p{L}\p{N}_-]+$/u.test(name)) throw new Error('文件名只能包含字母、数字、下划线和连字符。');

  const source = values.fixture
    ? { ...JSON.parse(readFileSync(values.fixture, 'utf8')), simulated: true }
    : readOrca(session);
  const data = summarize(source);
  const template = readFileSync(new URL('./src/panel.html', import.meta.url), 'utf8');
  // Escaping < prevents any reply or name from ending the inert JSON script node.
  const json = JSON.stringify(data).replaceAll('<', '\\u003c');
  const html = template.replace('__THEME__', values.theme).replace('id="data">null</script>', () => 'id="data">' + json + '</script>');
  const output = new URL('./预览/', import.meta.url);
  mkdirSync(output, { recursive: true });
  const filename = join(decodeURIComponent(output.pathname), `${name}-${values.theme}.html`);
  writeFileSync(filename, html);
  console.log(filename);
}

try {
  preview();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
