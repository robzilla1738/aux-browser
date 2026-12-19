// Runs the owner's actuation check (src/AuxComputerUseActuation.h) on each stdin line: prints "ok" or the refusal.
#include "AuxComputerUseActuation.h"
#include <iostream>
#include <string>

int main() {
  std::string line;
  while(std::getline(std::cin,line)){
    @autoreleasepool {
      NSData* data=[NSData dataWithBytes:line.data() length:line.size()];
      id decoded=[NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr];
      if(![decoded isKindOfClass:[NSDictionary class]]||![decoded[@"command"] isKindOfClass:[NSString class]]){std::cout<<"invalid json"<<std::endl;continue;}
      try{aux_computer_use::ValidateActuation(decoded,decoded[@"command"]);std::cout<<"ok"<<std::endl;}
      catch(const std::exception& error){std::cout<<error.what()<<std::endl;}
    }
  }
}
