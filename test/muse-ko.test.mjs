import assert from 'node:assert/strict';
import {currentMuseUi} from '../src/platform/macos/muse-ui.mjs';
import {sendCurrentMuseMessage,waitForMuseResponse,openNewMuseSideChat} from '../src/platform/macos/muse-actions.mjs';
import test from 'node:test';

// Korean Muse UI: 17.1 kept reply controls inside the response row, 20.1 moved them to
// text-less sibling rows. Sending must not need Muse to be the frontmost app.
test('Korean Muse 17.1 and 20.1: create side chat, focus-free send, wait, draft guard', async () => {
  const node=(role, title, children=[], value='')=>({role,title,children,value});
  const txt=v=>node('AXStaticText','',[],v);
  const button=t=>node('AXButton',t);
  const group=(...children)=>node('AXGroup','',children);
  const question=group(txt('나:'),group(txt('연결 확인')));
  const answer=text=>group(group(txt(text)),node('AXPopUpButton','추가 옵션'));
  const view=(...rows)=>group(button('새로운 사이드 채팅'),node('AXGroup','채팅 메시지',rows),node('AXTextArea','메시지 보내기'));
  const sent=view(question);
  const replied=view(question,answer('첫째'),answer('둘째'),group(button('답장')));
  assert.equal(currentMuseUi(sent).status,'waiting');
  assert.equal(currentMuseUi(group(sent,button('응답 중지'))).status,'running');
  assert.equal(currentMuseUi(replied).status,'completed');
  assert.equal(currentMuseUi(replied).messages.length,2);
  assert.equal(currentMuseUi(group(node('AXGroup','Chat messages',[group(txt('You:'),txt('hi')),group(txt('ok'),button('Reply'))]))).status,'completed');
  // Muse 20.1: reply controls sit in text-less sibling rows, tables repeat cells under AXColumn,
  // timestamps are Korean, and the composer of a named chat is titled "Message in <chat>".
  const table=node('AXTable','',[node('AXRow','',[txt('views')]),node('AXColumn','',[txt('views')])]);
  const v20=group(node('AXGroup','채팅 메시지',[group(txt('오후 4:21')),question,group(node('AXPopUpButton','추가 옵션')),
    group(button('응답 복사')),group(button('답장하기')),group(group(txt('결과'),table))]),node('AXTextArea','Message in 조사'));
  assert.equal(currentMuseUi(v20).status,'completed');
  assert.equal(currentMuseUi(v20).messages.at(-1).content,'결과\nviews');
  assert.equal(currentMuseUi(group(node('AXGroup','채팅 메시지',[group(txt('오후 4:21')),question]))).status,'waiting');
  let snapshot=view(), submit=0, presses=0;
  const helper=async (op,args,options)=>{
    if(op==='snapshot')return {ok:true,snapshot};
    if(op==='set-value'){assert.deepEqual(args,['메시지 보내기']);assert.equal(options.input,'연결 확인');
      snapshot=group(button('새로운 사이드 채팅'),node('AXGroup','채팅 메시지',[]),node('AXTextArea','메시지 보내기',[],'연결 확인'),button('보내기'));return {ok:true}}
    if(op==='press'&&args[0]==='보내기'){submit++;snapshot=sent;return {ok:true}}
    assert.equal(op,'press');assert.deepEqual(args,['새로운 사이드 채팅']);presses++;return {ok:true};
  };
  assert.ok((await openNewMuseSideChat({helper})).created);
  assert.ok((await sendCurrentMuseMessage('연결 확인',{helper})).accepted);
  snapshot=replied;
  assert.equal((await waitForMuseResponse({helper,stableMs:0})).response.content,'첫째\n둘째');
  snapshot=group(node('AXGroup','채팅 메시지',[]),node('AXTextArea','메시지 보내기',[],'쓰던 초안'));
  await assert.rejects(sendCurrentMuseMessage('연결 확인',{helper}),{code:'composer_not_empty'});
  await assert.rejects(sendCurrentMuseMessage('  ',{helper}),{code:'missing_input'});
  snapshot=group(node('AXGroup','채팅 메시지',[]),{role:'AXGroup',subrole:'AXApplicationDialog',title:'설정',children:[]});
  await assert.rejects(sendCurrentMuseMessage('연결 확인',{helper}),{code:'muse_dialog_open'});
  assert.equal(presses,1);assert.equal(submit,1);
  
});
