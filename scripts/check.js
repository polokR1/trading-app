"use strict";
const {readdirSync}=require("node:fs");
const {join,resolve}=require("node:path");
const {spawnSync}=require("node:child_process");
const root=resolve(__dirname,"..");
function files(directory) {
  return readdirSync(directory,{withFileTypes:true}).flatMap(item=>{
    if(["node_modules",".git",".runtime","dist"].includes(item.name)) return [];
    const target=join(directory,item.name);
    return item.isDirectory()?files(target):item.name.endsWith(".js")?[target]:[];
  });
}
let count=0;
for(const file of files(root)) {
  const result=spawnSync(process.execPath,["--check",file],{encoding:"utf8"});
  if(result.error || result.status!==0) {
    process.stderr.write(result.stderr || String(result.error));
    process.exit(1);
  }
  count++;
}
console.log(`Syntax checked: ${count} JavaScript files.`);
