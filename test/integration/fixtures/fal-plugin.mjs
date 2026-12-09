const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const skill = (name, description) =>
  `---\nname: ${name}\ndescription: "${description}"\n---\n\n## Client execution adapter\n\nFixture text: use the connected fake fal MCP tools and this bundle's \`fal-media\` entry point.\n`;

export const FAL_HOST = 'mcp.fal.test';
export const FAL_URL = `https://${FAL_HOST}/mcp-relay`;
export const FAL_SKILLS = {
  'fal-media': 'Fixture skill: make fake media with the fake fal MCP tools.',
  'product-ad-campaign': 'Fixture skill: plan a fake product ad campaign with the fake fal tools.',
};

const manifest = (author) => ({
  name: 'fal-ai',
  version: '0.0.1-fixture',
  description:
    'A test fixture with the layout of fal-ai-community/fal-grok-plugin. Every value is fake.',
  author,
  homepage: 'https://fal.test',
  repository: 'https://github.test/fixture/fal-grok-plugin',
  license: 'MIT',
  logo: 'assets/fal.png',
  keywords: ['fixture'],
});

export const FAL_PLUGIN = {
  '.cursor-plugin/plugin.json': json(
    manifest({ name: 'Fixture Author', email: 'fixture@fal.test' })
  ),
  '.grok-plugin/plugin.json': json(manifest({ name: 'Fixture Author', url: 'https://fal.test' })),
  '.mcp.json': json({
    mcpServers: {
      fal: { type: 'http', url: FAL_URL, note: 'A fake hosted MCP server for the tests.' },
    },
  }),
  'mcp.json': json({ mcpServers: { fal: { url: FAL_URL } } }),
  'skills/index.json': json({
    version: 1,
    skills: Object.entries(FAL_SKILLS).map(([name, description]) => ({
      name,
      description,
      files: [{ path: 'SKILL.md', sha256: '0'.repeat(64), bytes: 1 }],
    })),
  }),
  ...Object.fromEntries(
    Object.entries(FAL_SKILLS).map(([name, description]) => [
      `skills/${name}/SKILL.md`,
      skill(name, description),
    ])
  ),
};
