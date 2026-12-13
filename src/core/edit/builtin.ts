// 內建的編輯操作登記（engine.ts 載入時一起載入）。
import { registerOp } from './ops';
import { push } from './push';
import { material } from './material';
import { translate } from './translate';

registerOp('push', push);
registerOp('translate', translate);
registerOp('material', material);
