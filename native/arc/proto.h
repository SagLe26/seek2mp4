#include <stdint.h>
enum{M_BEGIN=1,M_FRAME=2,M_FINISH=3};enum{R_READY=1,R_RELEASED=2,R_FINISHED=3,R_ERROR=4};
struct msg{uint32_t type,stride,offset,size;uint64_t modifier;char path[1024];};
struct rep{uint32_t type,a,b,pad;double t_vpp,t_enc;char msg[256];};
