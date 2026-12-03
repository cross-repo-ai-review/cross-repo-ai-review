const path = require('path');
const { ModuleFederationPlugin } = require('webpack').container;

module.exports = (env, argv) => ({
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  plugins: [
    new ModuleFederationPlugin({
      name: 'shell',
      filename: 'remoteEntry.js',
      exposes: { './Nav': './src/Nav.js' },
      remotes: {
        checkout: argv.mode === 'production'
          ? 'checkoutApp@https://cdn.example.com/checkout/remoteEntry.js'
          : 'checkoutApp@http://localhost:3001/remoteEntry.js',
        profile: { external: 'profile@http://localhost:3002/remoteEntry.js' },
      },
      shared: { react: { singleton: true, requiredVersion: '^18.2.0' }, lodash: '^4.17.21' },
    }),
  ],
});
