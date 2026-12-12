// Node（worker_threads）的擁有者入口：對照腳本用。workerData＝{ shared, helpers, dir }（dir＝打包後幫手入口所在的資料夾）。
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { Owner } from './owner';
import { InlinePool, WorkerPool } from './pool';
import { type Port, nodePort } from './transport';

const { shared, helpers, dir } = workerData as { shared: boolean; helpers: number; dir: string };
new Owner(nodePort(parentPort!), {
  shared,
  makePool: (slots) => {
    if (helpers <= 0) return new InlinePool(slots);
    const ports: Port[] = [];
    for (let i = 0; i < helpers; i++) ports.push(nodePort(new Worker(join(dir, 'node-helper.js'))));
    return new WorkerPool(ports, slots);
  },
});
parentPort!.postMessage({ ready: { shared, helpers } });
