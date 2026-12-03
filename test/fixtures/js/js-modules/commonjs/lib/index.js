const { format } = require('date-fns');
const axios = require('axios');
const helpers = require('./helpers');

function slugify(text, separator = '-') {
  return format(text) + separator;
}

module.exports = { slugify, helpers, client: axios.create(), now: () => Date.now() };
module.exports.VERSION = '2.0.0';
