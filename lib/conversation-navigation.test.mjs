import assert from "node:assert/strict";
import test from "node:test";
import {conversationRailHeight,conversationRailMarks,conversationRailIndex,conversationRailKeyboardIndex} from "./conversation-navigation.ts";

test("bounded rail fits a real pane even for huge histories",()=>{
  assert.equal(conversationRailHeight(10000,900),280);
  assert.equal(conversationRailHeight(10000,400),184);
  assert.equal(conversationRailHeight(2,900),12);
  assert.equal(conversationRailHeight(1,900),0);
  const marks=conversationRailMarks(10000,6789,3999);
  assert.ok(marks.length<=30);
  assert.deepEqual([marks[0],marks.at(-1)],[0,9999]);
  assert.ok(marks.includes(6789)&&marks.includes(3999));
  assert.deepEqual(conversationRailMarks(3,1,null),[0,1,2]);
});
test("scrub and keyboard cover the unsampled turns and stay bounded",()=>{
  assert.equal(conversationRailIndex(-5,280,10000),0);
  assert.equal(conversationRailIndex(300,280,10000),9999);
  assert.equal(conversationRailIndex(140,280,10000),5000);
  for(const [key,index] of [["Home",0],["End",999],["PageUp",400],["PageDown",600],["ArrowRight",501],["ArrowLeft",499]])
    assert.equal(conversationRailKeyboardIndex(key,500,1000),index);
  assert.equal(conversationRailKeyboardIndex("ArrowUp",0,1000),0);
  assert.equal(conversationRailKeyboardIndex("ArrowDown",999,1000),999);
  assert.equal(conversationRailKeyboardIndex("Escape",500,1000),null);
});
