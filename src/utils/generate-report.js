const report = require('multiple-cucumber-html-reporter');

function generateReport() {
  report.generate({
    jsonDir: 'reports',
    reportPath: 'reports/html-report',
    metadata: {
      browser: {
        name: 'chrome',
        version: 'latest',
      },
      device: 'Desktop',
      platform: {
        name: process.platform,
      },
    },
    customData: {
      title: 'Test Run Info',
      data: [
        { label: 'Project', value: 'Playwright + Cucumber UI Tests' },
        { label: 'Release', value: '1.0.0' },
      ],
    },
  });
}

if (require.main === module) {
  generateReport();
}

module.exports = { generateReport };
