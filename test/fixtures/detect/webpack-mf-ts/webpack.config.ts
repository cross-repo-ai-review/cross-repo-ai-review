import { container } from 'webpack';

export default { plugins: [new container.ModuleFederationPlugin({ name: 'shell', remotes: {} })] };
