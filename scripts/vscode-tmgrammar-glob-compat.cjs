'use strict';

const Module = require('node:module');

const load = Module._load;
Module._load = function loadWithGlobDefault(request) {
  const loaded = load.apply(this, arguments);
  if (request === 'glob' && loaded && typeof loaded.globSync === 'function' && loaded.default === undefined) {
    return { ...loaded, default: loaded };
  }
  return loaded;
};
