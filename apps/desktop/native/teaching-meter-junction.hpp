#pragma once
#include "ComponentEssentials.h"
#include <algorithm>
#include <cmath>
#include <vector>

// Two passive meters between prescribed pressures. Supply one common
// junction pressure to the original Q valves at each native substep.
class HydraulicTeachingMeterJunction : public hopsan::ComponentC {
    struct Leg { double head, gain, bypass, crack; bool reverseIn; double *area, *command;
        double regulatorGain, mainArea, reverseArea, setting, band, drain, reverseCrack; };
    Leg legs[2]{};
    hopsan::Port *port;
    struct Node { double *wave, *impedance; };
    std::vector<Node> nodes;
    bool commonFlow;
    double *through[2];
    double compliance, initial, pressure, *cavity;
    double inflow(const Leg &leg, double p) const {
        const double dp=leg.head-p;
        if (leg.regulatorGain>0) {
            // Inlet meter in series with a reducing valve. The outlet is the
            // trial chamber pressure, so the opening law and both losses are known.
            const double lift=std::max(0.0,std::min(1.0,(leg.setting-(p-leg.drain))/leg.band));
            const double opening=dp>0 ? leg.mainArea*lift : leg.reverseArea;
            const double excess=dp>0 ? dp : -dp-leg.reverseCrack;
            if (*leg.area==0 || opening==0 || excess<=0) return 0;
            const double resistance=1/std::pow(leg.gain * *leg.area,2)+1/std::pow(leg.regulatorGain*opening,2);
            return std::copysign(std::sqrt(excess/resistance),dp);
        }
        const double extra=((dp>0)==leg.reverseIn) ? leg.bypass*std::sqrt(std::max(0.0,std::abs(dp)-leg.crack)) : 0;
        return std::copysign(leg.gain*(*leg.area*std::sqrt(std::abs(dp))+extra),dp);
    }
    void publish(bool initialStep) {
        for (const auto &leg : legs) {
            if (!std::isfinite(*leg.area) || *leg.area<0) { stopSimulation("Invalid meter area"); return; }
            *leg.command=*leg.area;
        }
        if (commonFlow) {
            const double a=legs[0].gain * *legs[0].area, b=legs[1].gain * *legs[1].area;
            const double dp=legs[0].head-legs[1].head;
            const double norm=std::hypot(a,b);
            double q=0;
            if (norm>0) {
                q=std::copysign(std::sqrt(std::abs(dp)),dp)*(std::min(a,b)/norm)*std::max(a,b);
                pressure=a<b ? legs[1].head+dp*std::pow(a/norm,2) : legs[0].head-dp*std::pow(b/norm,2);
            }
            *through[0]=legs[0].reverseIn ? -q : q;
            *through[1]=legs[1].reverseIn ? q : -q;
        } else if (!initialStep || compliance==0) {
            double low=std::min(pressure,std::min(legs[0].head,legs[1].head));
            double high=std::max(pressure,std::max(legs[0].head,legs[1].head));
            const auto balance=[&](double p) {
                return inflow(legs[0],p)+inflow(legs[1],p)-compliance*(p-pressure)/mTimestep;
            };
            if (balance(pressure)!=0) {
                for (int i=0; i<64; ++i) {
                    const double mid=low+(high-low)*.5;
                    if (mid==low || mid==high) break;
                    const double r=balance(mid);
                    if (r==0) {low=high=mid;break;}
                    if (r>0) low=mid; else high=mid;
                }
                pressure=low+(high-low)*.5;
            }
        }
        for (const auto &node : nodes) { *node.wave=pressure; *node.impedance=0; }
        // With two nonnegative prescribed heads, passive meters cannot draw
        // this chamber below zero. No displacement or flow source is present.
        *cavity=0;
    }
public:
    static hopsan::Component *Creator() {return new HydraulicTeachingMeterJunction;}
    void configure() {
        addConstant("commonFlow","Two storage-free symmetric openings","",false,commonFlow);
        addOutputVariable("flow1","First meter through flow","m^3/s",0,&through[0]);
        addOutputVariable("flow2","Second meter through flow","m^3/s",0,&through[1]);
        port=addPowerMultiPort("P1","NodeHydraulic");
        addConstant("compliance","Physical volume / bulk modulus","",0.0,compliance);
        addConstant("initial","Initial junction pressure","Pa",1e5,initial);
        for(int i=0;i<2;++i) {
            const hopsan::HString n=i?"2":"1";
            auto &leg=legs[i];
            addConstant(hopsan::HString("head")+n,"Outer prescribed pressure","Pa",1e5,leg.head);
            addConstant(hopsan::HString("gain")+n,"Discharge coefficient times sqrt(2/density)","",1.0,leg.gain);
            addConstant(hopsan::HString("bypass")+n,"Check bypass area","m^2",0.0,leg.bypass);
            addConstant(hopsan::HString("crack")+n,"Bypass cracking differential","Pa",0.0,leg.crack);
            addConstant(hopsan::HString("reverseIn")+n,"Bypass admits flow into junction","",false,leg.reverseIn);
            addConstant(hopsan::HString("regGain")+n,"Reducer coefficient times sqrt(2/density)","",0.0,leg.regulatorGain);
            addConstant(hopsan::HString("mainArea")+n,"Full reducer opening","m^2",0.0,leg.mainArea);
            addConstant(hopsan::HString("returnArea")+n,"Reverse check opening","m^2",0.0,leg.reverseArea);
            addConstant(hopsan::HString("setting")+n,"Pressure setting relative to drain","Pa",0.0,leg.setting);
            addConstant(hopsan::HString("band")+n,"Modulation band","Pa",1.0,leg.band);
            addConstant(hopsan::HString("drain")+n,"External drain pressure","Pa",0.0,leg.drain);
            addConstant(hopsan::HString("returnCrack")+n,"Reverse check cracking pressure","Pa",0.0,leg.reverseCrack);
            addInputVariable(hopsan::HString("area")+n,"Meter opening","m^2",0,&leg.area);
            addOutputVariable(hopsan::HString("command")+n,"Meter opening applied to valve","m^2",0,&leg.command);
        }
        addOutputVariable("cavity","Equivalent cavity volume","m^3",0,&cavity);
    }
    void initialize() {
        nodes.clear();
        for(size_t i=0;i<port->getNumPorts();++i) nodes.push_back({
            getSafeMultiPortNodeDataPtr(port,i,hopsan::NodeHydraulic::WaveVariable),
            getSafeMultiPortNodeDataPtr(port,i,hopsan::NodeHydraulic::CharImpedance)});
        pressure=initial;
        publish(true);
    }
    void simulateOneTimestep() { publish(false); }
};

class HydraulicTeachingSeriesMeterFace : public hopsan::ComponentQ {
    hopsan::Port *ends[2]; double *q,*flow[2],*pressure[2],*head[2];
public:
    static hopsan::Component *Creator(){return new HydraulicTeachingSeriesMeterFace;}
    void configure(){
        ends[0]=addPowerPort("P1","NodeHydraulic"); ends[1]=addPowerPort("P2","NodeHydraulic");
        addInputVariable("throughFlow","Common series flow","m^3/s",0,&q);
    }
    void initialize(){
        for(int k=0;k<2;k++){
            flow[k]=getSafeNodeDataPtr(ends[k],hopsan::NodeHydraulic::Flow);
            pressure[k]=getSafeNodeDataPtr(ends[k],hopsan::NodeHydraulic::Pressure);
            head[k]=getSafeNodeDataPtr(ends[k],hopsan::NodeHydraulic::WaveVariable);
        }
        simulateOneTimestep();
    }
    void simulateOneTimestep(){
        *flow[0]=-*q; *flow[1]=*q;
        *pressure[0]=*head[0]; *pressure[1]=*head[1];
    }
};
