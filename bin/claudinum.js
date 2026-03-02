#!/usr/bin/env node
'use strict';

const { createCLI } = require('../src/cli');

const program = createCLI();
program.parse(process.argv);
