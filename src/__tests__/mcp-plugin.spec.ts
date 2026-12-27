import * as fs from 'fs';
import * as path from 'path';
import { createTools } from '../mcp/index.js';

const root = path.join(import.meta.dirname, '..', '..', 'assistant-plugin');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8');

describe('assistant plugin', () => {
  test('the manifest and the server declaration are valid', () => {
    const manifest = JSON.parse(read('.claude-plugin/plugin.json'));
    expect(manifest).toMatchObject({ name: 'aws-viz', version: expect.stringMatching(/^\d+\.\d+\.\d+$/), description: expect.any(String) });
    const mcp = JSON.parse(read('.mcp.json'));
    expect(mcp.mcpServers['aws-viz']).toEqual({ command: 'npx', args: ['-y', '@muazothman/aws-viz', 'mcp', '--plugins'] });
    const pkg = JSON.parse(fs.readFileSync(path.join(root, '..', 'package.json'), 'utf-8'));
    expect(mcp.mcpServers['aws-viz'].args[1]).toBe(pkg.name);
  });

  test('every command has a description and names only tools that exist', () => {
    const tools = new Set(createTools().map((t) => t.name));
    const files = fs.readdirSync(path.join(root, 'commands')).filter((f) => f.endsWith('.md')).sort();
    expect(files).toEqual(['design.md', 'explain.md', 'review.md']);
    for (const file of files) {
      const text = read(`commands/${file}`);
      expect(text).toMatch(/^---\ndescription: .{20,}\n(argument-hint: .+\n)?---\n/);
      expect(text).toContain('$ARGUMENTS');
      const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]).filter((n) => n !== 'confirm_hash');
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) expect(tools).toContain(name);
    }
    // The flow: validate, fix, show the plan, ask, then generate with the approved hash.
    const design = read('commands/design.md');
    const order = ['describe_conventions', 'validate_diagram', '`plan`', 'Ask the user', '`generate`'].map((s) => design.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(design).toContain('confirm_hash');
    for (const tool of [...read('README.md').matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1])) expect(tools).toContain(tool);
    expect(read('README.md')).toContain('AGPL-3.0');
  });
});
