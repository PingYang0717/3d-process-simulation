// Node（worker_threads）的幫手入口：對照腳本用。
import { parentPort } from 'node:worker_threads';
import { serveHelper } from './helper';
import { nodePort } from './transport';

serveHelper(nodePort(parentPort!));
