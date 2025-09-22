const path = require('path');
const TerserPlugin = require('terser-webpack-plugin');
const webpack = require('webpack');
const packageJson = require('./package.json');

module.exports = {
  entry: {
    "index": './lib/index.js',
    "index.min": './lib/index.js'
  },
  output: {
    path: path.resolve(__dirname, './dist'),
    filename: '[name].js',
    libraryTarget: 'umd',
    libraryExport: 'default'   //默认导出
  },
  module: {
    rules: [
      {
        test: /worker\.js$/,
         use: { 
          loader: 'worker-loader' ,
          options: {
            inline: 'no-fallback' // 或 'fallback'
          }
        }
      }
    ]
  },
  optimization: {
    minimize: true,
    minimizer: [
      new TerserPlugin({
        include: /\.min\.js$/,
      })
    ]
  },
  resolve: {
    fallback: {
      'crypto': false,
      'path': false,
      'os': false
    }
  },
  plugins: [
    new webpack.DefinePlugin({
      'process.env.VERSION': JSON.stringify(packageJson.version)
    })
  ]
};