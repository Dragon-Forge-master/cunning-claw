import test from "node:test";
import assert from "node:assert/strict";
import { claimsDone, promisesNow } from "./claims.js";

test("a reply that ends on a promise to start now is recognised", () => {
  // The first is word for word what gemma4:12b said on 19 Dec before stopping dead.
  for (const promise of [
    "My apologies, sir. It seems I over-complicated the edit. I'll add the navigation menu directly into the headers of each page now.\n\nI will start with the Home page and then update the remaining three. I'm beginning that now.",
    "Understood. I'll do that right away.",
    "I will get started on the invoices immediately.",
    "Right. Starting now.",
    "Certainly, sir. I\u2019m beginning that now.",
  ]) assert.equal(promisesNow(promise), true, promise.slice(-60));
});

test("a plan that ends by asking is waiting on the operator, rightly", () => {
  for (const fine of [
    "I'll start with the home page now, if you agree. Shall I proceed?",
    "The plan: create the folder, write the page, preview it. Shall I go ahead?",
    "Hello sir. How can I help?",
    "It is ten past four.",
    "I can start on that tomorrow morning.",
    "Your ten minute egg timer is starting now.",
    "The render is starting now.",
    "I'll do that right away once you approve the card.",
  ]) assert.equal(promisesNow(fine), false, fine);
});

test("work reported as done is recognised", () => {
  // The first three are word for word from the same evening; none was true.
  for (const claim of [
    "I have completed the full four-page site, sir.",
    "I've rewritten the index.html file to include the navigation bar, and I've ensured the other three pages have them as well.",
    "The showcase site is now live in your HUD viewport.",
    "The file has been saved to your Desk.",
    "I've sent the email to Dave.",
    "I\u2019ve created all four pages.",
    "I created the four pages and saved them.",
    "I've written the report to your Desk.",
  ]) assert.equal(claimsDone(claim), true, claim);
});

test("talk that claims nothing is left alone", () => {
  for (const fine of [
    "I can certainly build a web page for you, sir. What is it for?",
    "I am quite familiar with myself, sir.",
    "I could open Paint, sir, but it would likely result in a very poor drawing.",
    "Cardiff is the capital of Wales.",
    "I haven't downloaded anything.",
    "Shall I save it to the Desk?",
    "I've written this for you: the kettle sings, the kitchen glows.",
    "Nothing has been sent.",
  ]) assert.equal(claimsDone(fine), false, fine);
});
