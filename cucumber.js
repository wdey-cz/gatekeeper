const parallel = process.env.PARALLEL ? parseInt(process.env.PARALLEL, 10) : undefined;

module.exports = {
  default: {
    paths: ['src/features/**/*.feature'],
    require: ['src/support/world.ts', 'src/support/hooks.ts', 'src/steps/**/*.ts'],
    requireModule: ['tsx'],
    format: [
      'progress-bar',
      'json:reports/cucumber-report.json',
    ],
    formatOptions: { snippetInterface: 'async-await' },
    timeout: 30000,
    publishQuiet: true,
    ...(parallel && { parallel }),
  },
};
