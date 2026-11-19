"use strict";

// No HTTP client, credentials, user-selected endpoint or fallback exists here.
const DESCRIPTORS = Object.freeze({
  paper:Object.freeze({canTrade:true,reason:"Lokalna symulacja na cenach syntetycznych.",restOrigin:null}),
  "bybit-demo":Object.freeze({canTrade:false,reason:"Bybit Demo: adapter niepołączony; zlecenia zablokowane.",restOrigin:"https://api-demo.bybit.com"}),
  live:Object.freeze({canTrade:false,reason:"Live: rzeczywisty handel wyłączony w tej wersji.",restOrigin:"https://api.bybit.com"})
});
function capabilities(environment) {
  const {canTrade,reason}=DESCRIPTORS[environment];
  return {canTrade,reason};
}
function requirePaper(environment) {
  if(environment!=="paper") throw Object.assign(new Error("To środowisko nie obsługuje wykonania zleceń w tej wersji."),{code:"ENVIRONMENT_BLOCKED"});
}
module.exports={capabilities,requirePaper};
