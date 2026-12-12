// 瀏覽器的幫手 Worker 入口。
import { serveHelper } from './helper';
import { webPort } from './transport';

serveHelper(webPort(self as unknown as Parameters<typeof webPort>[0]));
