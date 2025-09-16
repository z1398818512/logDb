import Dexie from 'dexie';
console.log(111)
debugger
self.onmessage = function(e) {
    debugger
    console.log(Dexie)
  const { type, data, messageId } = e.data;
  console.log('收到主线程消息:', type, data, messageId);
}