"use strict";

const DESCRIPTORS = Object.freeze({
  paper:Object.freeze({canTrade:true,reason:"Lokalna symulacja na cenach syntetycznych.",restOrigin:null}),
  "paper-market":Object.freeze({canTrade:true,reason:"Symulacja na publicznych notowaniach Bybit Global.",restOrigin:null}),
  "bybit-demo":Object.freeze({canTrade:false,reason:"Bybit Demo: odczyt rachunku bez możliwości składania zleceń.",restOrigin:"https://api-demo.bybit.com"}),
  live:Object.freeze({canTrade:false,reason:"Live: rzeczywisty handel wyłączony w tej wersji.",restOrigin:"https://api.bybit.com"})
});
function capabilities(environment) {
  const {canTrade,reason}=DESCRIPTORS[environment];
  return {canTrade,reason};
}
function requirePaper(environment) {
  if(environment!=="paper" && environment!=="paper-market") throw Object.assign(new Error("To środowisko nie obsługuje wykonania zleceń w tej wersji."),{code:"ENVIRONMENT_BLOCKED"});
}
module.exports={capabilities,requirePaper};
