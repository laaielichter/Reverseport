#!/usr/bin/env node
import { benchmark } from './src/trace-lab.mjs';
console.log(JSON.stringify(benchmark(), null, 2));
