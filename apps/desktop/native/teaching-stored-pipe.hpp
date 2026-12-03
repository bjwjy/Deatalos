#pragma once
#include "ComponentEssentials.h"
#include "teaching-port-diagnostic.hpp"
#include <algorithm>
#include <cmath>
#include <vector>

// End inventory of a working line. Each external Q port sees the same
// accepted pressure. The hydraulic exchange port supplies the provisional
// signed head and h/compliance to the implicit pipe flow solve.
class HydraulicTeachingPipeEnd : public hopsan::ComponentC {
    hopsan::Port *external,*joint;
    struct Node {double *q,*c;};
    std::vector<Node> nodes;
    double volume,bulk,initial,inventory,*c,*z,*q,*cavity;
    bool monitor, filteredOutlet;
    double boundaryHead,boundaryConductance;
    void predictLinearLoad() {
        const double stepImpedance=mTimestep*bulk/volume;
        const double fraction=1/(1+stepImpedance*boundaryConductance);
        *z=stepImpedance*fraction;
        *c=bulk*inventory/volume*fraction + (1-fraction)*boundaryHead;
    }
public:
    static hopsan::Component *Creator(){return new HydraulicTeachingPipeEnd;}
    void configure(){
        external=addPowerMultiPort("P1","NodeHydraulic","",hopsan::Port::NotRequired);
        joint=addPowerPort("joint","NodeHydraulic");
        addConstant("V","Combined physical oil volume","m^3",1e-4,volume);
        addConstant("bulk","Effective bulk modulus","Pa",1e9,bulk);
        addConstant("initial","Initial pressure","Pa",1e5,initial);
        addConstant("boundaryHead","Fixed pressure beyond a linear branch","Pa",0.0,boundaryHead);
        addConstant("boundaryConductance","Linear branch to the fixed boundary","m^3/s/Pa",0.0,boundaryConductance);
        addConstant("filteredOutlet","Filter flow is included in the implicit joint exchange","",false,filteredOutlet);
        addConstant("stopAtFloor","Stop the single-phase model at the pressure floor","",false,monitor);
        addOutputVariable("cavity","Equivalent cavity volume","m^3",0,&cavity);
    }
    void initialize(){
        if(!(volume>0 && bulk>0 && initial>=0)) {stopSimulation("Invalid work pipe inventory");return;}
        c=getSafeNodeDataPtr(joint,hopsan::NodeHydraulic::WaveVariable);
        z=getSafeNodeDataPtr(joint,hopsan::NodeHydraulic::CharImpedance);
        q=getSafeNodeDataPtr(joint,hopsan::NodeHydraulic::Flow);
        *c=initial;*z=mTimestep*bulk/volume;*q=0;inventory=volume*initial/bulk;*cavity=0;
        *getSafeNodeDataPtr(joint,hopsan::NodeHydraulic::Pressure)=initial;
        if(boundaryConductance>0) predictLinearLoad();
        nodes.clear();
        for(size_t i=0;i<external->getNumPorts();++i) {
            nodes.push_back({getSafeMultiPortNodeDataPtr(external,i,hopsan::NodeHydraulic::Flow),
                             getSafeMultiPortNodeDataPtr(external,i,hopsan::NodeHydraulic::WaveVariable)});
            *nodes.back().c=initial;
            *getSafeMultiPortNodeDataPtr(external,i,hopsan::NodeHydraulic::CharImpedance)=0;
        }
    }
    void simulateOneTimestep(){
        if(boundaryConductance>0) {
            // The pipe solver already included this branch in the accepted
            // pressure. Charge its physical flow exactly once at that head.
            const double pressure=std::max(0.0,*c+*z* *q);
            inventory+=mTimestep*boundaryConductance*(boundaryHead-pressure);
        }
        inventory+=mTimestep* *q;
        if(!std::isfinite(inventory)){stopSimulation("Nonfinite work pipe inventory");return;}
        if(exhaustedOilVolume(*this,"H",inventory,volume))return;
        const double head=bulk*inventory/volume;
        HydraulicPortFault fault;
        if(monitor)fault.observe("P1",head,*q,0,true);
        if(fault.stop(*this))return;
        *cavity=std::max(0.0,-inventory);
        double incoming=0;
        for(const auto &node:nodes){*node.c=std::max(0.0,head);incoming+=*node.q;}
        if(boundaryConductance>0) predictLinearLoad();
        else {
            if(!filteredOutlet) inventory+=mTimestep*incoming;
            *c=bulk*inventory/volume;
        }
    }
};

// R*q = max(0,c1-z1*q) - max(0,c2+z2*q). A dry endpoint
// retains signed inventory until refill. Publish the completed interval at
// the faces while the two C owners receive the next conservative exchange.
class HydraulicTeachingStoredPipe : public hopsan::ComponentQ {
    struct End {hopsan::Port *joint,*face;double *c,*z,*q,*p,*flow,accepted;};
    End ends[2]{};
    double resistance,gain,*area,transfer=0;
    bool linearBoundary=false;
    int filterEnd=0;
    double filterHead=0,filterLoss=0,filterTailLoss=0,acceptedDrain=0;
    hopsan::Port *filterPorts[4]{};
    double *filterP[4]{},*filterQ[4]{};
    void publishFilter(){
        *filterP[0]=ends[filterEnd-1].accepted; *filterP[1]=filterHead;
        *filterQ[0]=-acceptedDrain; *filterQ[1]=acceptedDrain;
        if(filterTailLoss>0){
            *filterP[2]=*filterP[3]=filterHead+filterTailLoss*acceptedDrain*std::abs(acceptedDrain);
            *filterQ[2]=acceptedDrain; *filterQ[3]=-acceptedDrain;
        }
    }

    // Eliminate pipe flow from the two backward-Euler inventory equations.
    // With pB the filtered end, q=(cA-pB)/(R+zA) for a wet upstream
    // inventory. For a dry one use pA=0. The remaining filter law is
    // K*f*abs(f)+Zeq*f=Ceq-tank. Both inventories share the solved q.
    void filteredExchange(){
        const bool reversed=filterEnd==1;
        auto &a=ends[reversed?1:0], &b=ends[reversed?0:1];
        double q=0,drain=0,pa=0,pb=0;
        for(int trial=0;trial<2;trial++){
            const double upstream=trial?0:*a.c, path=resistance+(trial?0:*a.z);
            const double fraction=*b.z/(path+*b.z);
            const double zeq=path*fraction;
            const double ceq=upstream*fraction+*b.c*(path/(path+*b.z));
            const double dp=ceq-filterHead;
            drain=2*dp/(zeq+std::hypot(zeq,2*std::sqrt(filterLoss*std::abs(dp))));
            pb=filterHead+filterLoss*drain*std::abs(drain);
            if(pb<=0){pb=0;drain=-std::sqrt(filterHead/filterLoss);}
            q=(upstream-pb)/path;
            pa=trial?0:*a.c-*a.z*q;
            if(pa>=0)break;
        }
        *a.q=-q; *b.q=q-drain;
        a.accepted=pa; b.accepted=pb;
        transfer=reversed?-q:q;
        acceptedDrain=drain;
    }
    double through(double dp,double linear) const {
        if(dp==0)return 0;
        if(gain==0)return dp/linear;
        if(*area==0)return 0;
        const double a=gain * *area;
        return 2*dp/(linear+std::hypot(linear,2*std::sqrt(std::abs(dp))/a));
    }
public:
    static hopsan::Component *Creator(){return new HydraulicTeachingStoredPipe;}
    void configure(){
        addConstant("linearBoundary","End includes a fixed-head linear load","",false,linearBoundary);
        addConstant("R","Laminar line resistance","Pa s/m^3",1.0,resistance);
        filterPorts[0]=addPowerPort("FilterIn","NodeHydraulic","",hopsan::Port::NotRequired);
        filterPorts[1]=addPowerPort("FilterOut","NodeHydraulic","",hopsan::Port::NotRequired);
        filterPorts[2]=addPowerPort("FilterFirstOut","NodeHydraulic","",hopsan::Port::NotRequired);
        filterPorts[3]=addPowerPort("FilterSecondIn","NodeHydraulic","",hopsan::Port::NotRequired);
        addConstant("filterEnd","End draining through a symmetric filter (1 or 2)","",0,filterEnd);
        addConstant("filterHead","Pressure beyond the filter","Pa",0.0,filterHead);
        addConstant("filterLoss","Quadratic filter resistance","",0.0,filterLoss);
        addConstant("filterTailLoss","Quadratic resistance of the downstream filter","",0.0,filterTailLoss);
        addConstant("gain","Opening coefficient times sqrt(2/density)","",0.0,gain);
        addInputVariable("A","Meter area","m^2",0,&area);
        for(int k=0;k<2;k++){
            ends[k].joint=addPowerPort(k?"Joint2":"Joint1","NodeHydraulic");
            ends[k].face=addPowerPort(k?"P2":"P1","NodeHydraulic","",hopsan::Port::NotRequired);
        }
    }
    void initialize(){
        if(!(resistance>0 || gain>0) || !std::isfinite(resistance) || !std::isfinite(gain)){stopSimulation("Invalid stored pipe resistance");return;}
        for(auto &e:ends){
            e.c=getSafeNodeDataPtr(e.joint,hopsan::NodeHydraulic::WaveVariable);
            e.z=getSafeNodeDataPtr(e.joint,hopsan::NodeHydraulic::CharImpedance);
            e.q=getSafeNodeDataPtr(e.joint,hopsan::NodeHydraulic::Flow);
            e.p=getSafeNodeDataPtr(e.face,hopsan::NodeHydraulic::Pressure);
            e.flow=getSafeNodeDataPtr(e.face,hopsan::NodeHydraulic::Flow);
            const double initial=*getSafeNodeDataPtr(e.joint,hopsan::NodeHydraulic::Pressure);
            e.accepted=*e.p=std::max(0.0,initial);
            *e.q=0;
        }
        if(filterEnd){
            if((filterEnd!=1 && filterEnd!=2) || !(filterLoss>0 && resistance>0 && filterHead>=0 &&
                filterTailLoss>=0 && filterTailLoss<filterLoss)){
                stopSimulation("Invalid filtered line boundary");return;
            }
            for(int i=0;i<(filterTailLoss>0?4:2);i++){
                filterP[i]=getSafeNodeDataPtr(filterPorts[i],hopsan::NodeHydraulic::Pressure);
                filterQ[i]=getSafeNodeDataPtr(filterPorts[i],hopsan::NodeHydraulic::Flow);
            }
            const double dp=ends[filterEnd-1].accepted-filterHead;
            acceptedDrain=std::copysign(std::sqrt(std::abs(dp)/filterLoss),dp);
            publishFilter();
        }
        transfer=through(ends[0].accepted-ends[1].accepted,resistance);
        *ends[0].flow=-transfer; *ends[1].flow=transfer;
        // Publish the specified initial state, then prepare the first exchange
        // from the predictor before either inventory advances.
        if(linearBoundary || filterEnd || ends[0].accepted!=ends[1].accepted) simulateOneTimestep();
    }
    void simulateOneTimestep(){
        auto &a=ends[0], &b=ends[1];
        *a.p=a.accepted;*b.p=b.accepted;*a.flow=-transfer;*b.flow=transfer;
        if(!std::isfinite(*area) || *area<0 || !(*a.z>0 && *b.z>0 && std::isfinite(*a.c) && std::isfinite(*b.c))){
            stopSimulation("Invalid stored pipe exchange");return;
        }
        if(filterEnd){
            publishFilter();
            filteredExchange();return;
        }
        // Test each candidate against its own dry-end inequality. With a
        // large void the two-wet trial can put both heads below zero; its
        // first negative head alone cannot identify which end supplies oil.
        const double fromA=through(std::max(0.0,*a.c),resistance+*a.z);
        const double fromB=through(-std::max(0.0,*b.c),resistance+*b.z);
        if(*b.c+*b.z*fromA<=0) transfer=fromA;
        else if(*a.c-*a.z*fromB<=0) transfer=fromB;
        else transfer=through(*a.c-*b.c,resistance+*a.z+*b.z);
        *a.q=-transfer; *b.q=transfer;
        a.accepted=std::max(0.0,*a.c-*a.z*transfer);
        b.accepted=std::max(0.0,*b.c+*b.z*transfer);
    }
};

// Each segment retains native P1/P2 readbacks. Faces carry the resistance to
// the chain solver, which writes the signed flow and pressure on both ends.
class HydraulicTeachingPipeFaces : public hopsan::ComponentC {
    hopsan::Port *port[2]; double resistance;
public:
    static hopsan::Component *Creator(){return new HydraulicTeachingPipeFaces;}
    void configure(){
        port[0]=addPowerPort("P1","NodeHydraulic"); port[1]=addPowerPort("P2","NodeHydraulic");
        addConstant("R","Segment resistance","Pa s/m^3",1.0,resistance);
    }
    void initialize(){
        for(auto p:port) *getSafeNodeDataPtr(p,hopsan::NodeHydraulic::CharImpedance)=resistance;
    }
    void simulateOneTimestep(){}
};

// Backward Euler for the ordered physical inventories: p=max(0,c+z*netFlow),
// q=(p_left-p_right)/R. A prescribed head has z=0. The wet subsystem is
// tridiagonal. Refill can activate adjacent dry nodes; no artificial volume
// or time-step subcycling enters the liquid balance.
class HydraulicTeachingPipeChain : public hopsan::ComponentQ {
    struct Node {double *c,*z,*q,*p;};
    struct Face {double *p,*q;};
    hopsan::Port *joints,*faces;
    std::vector<Node> nodes;
    std::vector<Face> ends;
    std::vector<double> g,head,net,upper,rhs,accepted,transfer;
    std::vector<bool> wet;
    void publish(){
        for(size_t i=0;i<nodes.size();i++) *nodes[i].p=accepted[i];
        for(size_t k=0;k<g.size();k++){
            *ends[2*k].p=accepted[k]; *ends[2*k+1].p=accepted[k+1];
            *ends[2*k].q=-transfer[k]; *ends[2*k+1].q=transfer[k];
        }
    }
public:
    static hopsan::Component *Creator(){return new HydraulicTeachingPipeChain;}
    void configure(){
        joints=addPowerMultiPort("Joints","NodeHydraulic"); faces=addPowerMultiPort("Faces","NodeHydraulic");
    }
    void initialize(){
        const size_t n=joints->getNumPorts();
        if(n<2 || faces->getNumPorts()!=2*(n-1)){stopSimulation("Invalid stored chain connectivity");return;}
        nodes.clear();ends.clear();g.clear();
        for(size_t i=0;i<n;i++)nodes.push_back({
          getSafeMultiPortNodeDataPtr(joints,i,hopsan::NodeHydraulic::WaveVariable),
          getSafeMultiPortNodeDataPtr(joints,i,hopsan::NodeHydraulic::CharImpedance),
          getSafeMultiPortNodeDataPtr(joints,i,hopsan::NodeHydraulic::Flow),
          getSafeMultiPortNodeDataPtr(joints,i,hopsan::NodeHydraulic::Pressure)});
        for(size_t i=0;i<2*(n-1);i++){
            ends.push_back({getSafeMultiPortNodeDataPtr(faces,i,hopsan::NodeHydraulic::Pressure),
                            getSafeMultiPortNodeDataPtr(faces,i,hopsan::NodeHydraulic::Flow)});
            if(i%2==0){
                const double r=*getSafeMultiPortNodeDataPtr(faces,i,hopsan::NodeHydraulic::CharImpedance);
                if(!(r>0 && std::isfinite(r))){stopSimulation("Invalid stored chain resistance");return;}
                g.push_back(1/r);
            }
        }
        head.resize(n);net.resize(n);upper.resize(n);rhs.resize(n);wet.resize(n);accepted.resize(n);transfer.resize(n-1);
        for(size_t i=0;i<n;i++){accepted[i]=std::max(0.0,*nodes[i].c);*nodes[i].q=0;}
        for(size_t i=0;i<g.size();i++)transfer[i]=g[i]*(accepted[i]-accepted[i+1]);
        // Publish the specified initial heads and prepare the first interval's net flows.
        simulateOneTimestep();
    }
    void simulateOneTimestep(){
        publish();
        const size_t n=nodes.size();
        for(size_t i=0;i<n;i++){
            const double z=*nodes[i].z,c=*nodes[i].c;
            if(!std::isfinite(c)||!std::isfinite(z)||z<0){stopSimulation("Invalid stored chain inventory");return;}
            wet[i]=c>0;
        }
        for(size_t pass=0;pass<=n;pass++){
            for(size_t i=0;i<n;i++){
                const double z=*nodes[i].z;
                const double left=wet[i] && i ? z*g[i-1]:0, right=wet[i] && i+1<n ? z*g[i]:0;
                const double diag=1+left+right-(i?left*upper[i-1]:0);
                upper[i]=right/diag;
                rhs[i]=((wet[i]?*nodes[i].c:0)+(i?left*rhs[i-1]:0))/diag;
            }
            for(size_t i=n;i-->0;)head[i]=rhs[i]+(i+1<n?upper[i]*head[i+1]:0);
            std::fill(net.begin(),net.end(),0.0);
            for(size_t i=0;i<g.size();i++){
                transfer[i]=g[i]*(head[i]-head[i+1]);net[i]-=transfer[i];net[i+1]+=transfer[i];
            }
            bool changed=false;
            for(size_t i=0;i<n;i++){
                if(!std::isfinite(net[i]) || !std::isfinite(head[i])){stopSimulation("Nonfinite stored chain balance");return;}
                if(!wet[i] && *nodes[i].c+*nodes[i].z*net[i]>0){wet[i]=true;changed=true;}
            }
            if(!changed){
                for(size_t i=0;i<n;i++){*nodes[i].q=net[i];accepted[i]=head[i];}
                return;
            }
        }
        stopSimulation("Stored chain active set did not converge");
    }
};
