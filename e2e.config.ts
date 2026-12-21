import {web} from '@e2e-dev/web'
const {AIQA_URL:url, AIQA_CDP:cdp}=process.env
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)||!/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+$/.test(cdp))throw Error('Use isolated demo commands only')
export default {
  tests:'examples/orders/ORD-001.e2e.ts',workers:1,retries:0,actionTimeout:5000,assertionTimeout:5000,
  targets:[{engine:web({connect:{cdpEndpoint:()=>cdp}}),app:{url}}]
}
