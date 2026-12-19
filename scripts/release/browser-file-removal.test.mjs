import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {repoRoot} from '../lib/repo-root.mjs';

test('native recording removal preserves replacements, links and files whose owner changed', {skip: process.platform !== 'darwin' && 'Darwin file operations'}, async () => {
  await mkdir(path.join(repoRoot, 'out'), {recursive: true});
  const work = await mkdtemp(path.join(repoRoot, 'out/test-browser-file-removal-'));
  const source = path.join(repoRoot, 'apps/daemon/native/owner/src');
  try {
    await writeFile(path.join(work, 'test.cc'), `
#include <array>
#include <cassert>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <functional>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include "AuxBrowserFileRemoval.inc"
namespace fs=std::filesystem;
void writeFile(const fs::path& path,const std::string& text) {std::ofstream out(path);out<<text;out.close();assert(out.good());}
std::string readFile(const fs::path& path) {std::ifstream in(path);return {std::istreambuf_iterator<char>(in),{}};}
struct stat identity(const fs::path& path) {struct stat found{};assert(lstat(path.c_str(),&found)==0);return found;}
int main(int argc,char** argv) {
  assert(argc==2);const fs::path root=argv[1];int cases=0;
  const auto run=[&](const char* name,const auto& check) {
    const auto dir=root/name;assert(fs::create_directory(dir));
    const auto file=dir/"clip.webm";writeFile(file,"original");const auto saved=identity(file);
    int fd=open(dir.c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC);assert(fd>=0);
    check(fd,dir,file,saved);assert(close(fd)==0);++cases;
  };
  run("ordinary",[](int fd,const auto& dir,const auto&,const auto& saved) {
    writeFile(dir/"other","unrelated");
    const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return true;});
    assert(result.error.empty()&&!result.uncertain&&!fs::exists(dir/"clip.webm"));
    assert(readFile(dir/"other")=="unrelated");
  });
  run("replaced",[](int fd,const auto& dir,const auto& file,const auto& saved) {
    fs::rename(file,dir/"old");writeFile(file,"replacement");
    const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return true;});
    assert(!result.error.empty()&&!result.uncertain);
    assert(readFile(file)=="replacement"&&readFile(dir/"old")=="original");
  });
  run("edited",[](int fd,const auto&,const auto& file,const auto& saved) {
    writeFile(file,"changed recording");
    assert(!RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return true;}).error.empty());
    assert(readFile(file)=="changed recording");
  });
  run("symbolic",[](int fd,const auto& dir,const auto& file,const auto& saved) {
    fs::rename(file,dir/"original");writeFile(dir/"other","unrelated");fs::create_symlink(dir/"other",file);
    assert(!RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return true;}).error.empty());
    assert(fs::is_symlink(file)&&readFile(dir/"other")=="unrelated");
  });
  run("hard-link",[](int fd,const auto& dir,const auto& file,const auto& saved) {
    fs::create_hard_link(file,dir/"other");
    assert(!RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return true;}).error.empty());
    assert(readFile(file)=="original"&&fs::exists(dir/"other"));
  });
  run("owner-before",[](int fd,const auto&,const auto& file,const auto& saved) {
    const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return false;});
    assert(!result.error.empty()&&!result.uncertain&&readFile(file)=="original");
  });
  run("owner-during",[](int fd,const auto&,const auto& file,const auto& saved) {
    int checks=0;const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[&]{return ++checks==1;});
    assert(!result.error.empty()&&!result.uncertain&&readFile(file)=="original");
    assert(identity(file).st_ino==saved.st_ino);
  });
  run("replacement-race",[](int fd,const auto& dir,const auto& file,const auto& saved) {
    int checks=0;const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[&]{
      if(++checks==1){fs::rename(file,dir/"original");writeFile(file,"replacement");}return true;
    });
    assert(!result.error.empty()&&!result.uncertain);
    assert(readFile(file)=="replacement"&&readFile(dir/"original")=="original");
  });
  run("recovery-conflict",[](int fd,const auto& dir,const auto& file,const auto& saved) {
    int checks=0;const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[&]{
      if(++checks==2){writeFile(file,"replacement");return false;}return true;
    });
    assert(!result.error.empty()&&result.uncertain&&readFile(file)=="replacement");
    int retained=0;for(const auto& entry:fs::directory_iterator(dir))if(entry.path().filename().string().starts_with(".aux-browser-delete-")){
      assert(readFile(entry.path())=="original");++retained;
    }assert(retained==1);
  });
  run("already-absent",[](int fd,const auto&,const auto& file,const auto& saved) {
    fs::remove(file);const auto result=RemovePublishedBrowserFile(fd,"clip.webm",saved,[]{return true;});
    assert(result.error.empty()&&!result.uncertain);
  });
  assert(cases==10);std::puts("10 native removal cases passed");
}
`);
    const binary = path.join(work, 'test');
    execFileSync('xcrun', ['clang++', '-std=c++20', '-I', source,
      path.join(work, 'test.cc'), '-o', binary], {stdio: 'pipe'});
    assert.match(execFileSync(binary, [work], {encoding: 'utf8'}), /10 native removal cases passed/);
  } finally {
    await rm(work, {recursive: true, force: true});
  }
});
