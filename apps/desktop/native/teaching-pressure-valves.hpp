// E1.2S08: finite quasistatic pressure-control constitutive models.
// Only local TLM equations are solved here; Hopsan owns network/time coupling.
#include "ComponentEssentials.h"
#include "teaching-implicit-node.hpp"
#include "teaching-port-diagnostic.hpp"
#include "teaching-valve-boundary.hpp"
#include "teaching-pilot-check-flow.hpp"
#include <array>
#include <algorithm>
#include <cmath>
using namespace hopsan;
class HydraulicTeachingPressureValve : public teaching_network::AlgebraicQ {
    const int kind; // 0 reducer, 1 sequence, 2 externally drained pilot check, 3 internally drained pilot check.
    std::array<Port*,4> ports{};
    std::array<double*,4> p{}, q{}, c{}, z{};
    double *area, *coefficient, *density, *setting=nullptr, *band=nullptr;
    double *reverseArea=nullptr, *crack, *ratio=nullptr;
    static double through(double dc, double impedance, double a, double cq, double rho, double bias) {
        const double excess=dc-bias;
        if(excess<=0 || a==0) return 0;
        const double resistance=rho/(2*cq*cq*a*a);
        return 2*excess/(impedance+std::sqrt(impedance*impedance+4*resistance*excess));
    }
    int floorPorts=0, movingFloorPorts=0, meterSide=-1;
    double meterGain=0, initialFace=1e5, lastFace=0;
    double *meterArea=nullptr, *facePressure=nullptr, *faceFlow=nullptr;
    Port *face=nullptr, *drainSense=nullptr;
    double drainHead=0, drainR=0, *senseWave=nullptr, *senseZ=nullptr;
public:
    explicit HydraulicTeachingPressureValve(int k) : kind(k) {}
    static Component *Reducer() { return new HydraulicTeachingPressureValve(0); }
    static Component *Sequence() { return new HydraulicTeachingPressureValve(1); }
    static Component *PilotCheck() { return new HydraulicTeachingPressureValve(2); }
    static Component *PilotCheckInternal() { return new HydraulicTeachingPressureValve(3); }
    void configure() {
        rememberHistory(&lastFace);
        addConstant("movingFloorPorts","Ports with a moving inventory at zero valve flow","",0,movingFloorPorts);
        addConstant("floorPorts","Main ports connected to an equivalent oil inventory","",0,floorPorts);
        const char *main0=kind>=2?"A":"P", *main1=kind>=2?"B":"A";
        ports[0]=addPowerPort(main0,"NodeHydraulic");
        ports[1]=addPowerPort(main1,"NodeHydraulic");
        if(kind>=2) ports[2]=addPowerPort("X","NodeHydraulic");
        if(kind!=3) ports[kind==2?3:2]=addPowerPort("Y","NodeHydraulic","",kind==2?Port::NotRequired:Port::Required);
        if(kind==2) {
            drainSense=addReadPort("DrainSense","NodeHydraulic","Filter inlet characteristic",Port::NotRequired);
            addConstant("drainHead","Fixed pressure beyond drain filter","Pa",0.0,drainHead);
            addConstant("drainR","Symmetric quadratic resistance of drain filter","",0.0,drainR);
        }
        addInputVariable("area","Finite main opening","m^2",1e-5,&area);
        addInputVariable("Cq","Discharge coefficient","",.67,&coefficient);
        addInputVariable("rho","Density","kg/m^3",870,&density);
        addInputVariable("crack","Forward check or reverse bypass cracking differential","Pa",1e5,&crack);
        if(kind>=2) addInputVariable("ratio","Pilot area to seat area ratio","",3,&ratio);
        else {
            face=addPowerPort("MeterFace","NodeHydraulic","",Port::NotRequired);
            addConstant("meterSide","Series metering port index","",-1,meterSide);
            addConstant("meterGain","Meter coefficient times sqrt(2/density)","",0.0,meterGain);
            addConstant("initialFace","Initial blocked junction pressure","Pa",1e5,initialFace);
            addInputVariable("meterArea","Series metering area","m^2",0,&meterArea);
            addInputVariable("setting","Control pressure relative to Y","Pa",3e6,&setting);
            addInputVariable("band","Finite pressure modulation band","Pa",5e5,&band);
            addInputVariable("reverseArea","Optional reverse bypass; zero disables","m^2",0,&reverseArea);
        }
    }
    void initialize() {
        if(drainSense && drainSense->isConnected()) {
            senseWave=getSafeNodeDataPtr(drainSense,NodeHydraulic::WaveVariable);
            senseZ=getSafeNodeDataPtr(drainSense,NodeHydraulic::CharImpedance);
        } else if(kind==2 && !ports[3]->isConnected()) {
            stopSimulation("External pilot drain is disconnected"); return;
        }
        if(face) {
            facePressure=getSafeNodeDataPtr(face,NodeHydraulic::Pressure);
            faceFlow=getSafeNodeDataPtr(face,NodeHydraulic::Flow);
            lastFace=initialFace;
        }
        for(int i=0;i<(kind==2?4:3);i++) {
            p[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::Pressure);
            q[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::Flow);
            c[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::WaveVariable);
            z[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::CharImpedance);
        }
        simulateOneTimestep();
    }
    void calculate() override {
        if(!std::isfinite(*area) || !std::isfinite(*coefficient) || !std::isfinite(*density) ||
           !std::isfinite(*crack) || *area<=0 || *coefficient<=0 || *density<=0 || *crack<0 ||
           (kind>=2 && (!std::isfinite(*ratio) || *ratio<=0)) ||
           (kind<2 && (!std::isfinite(*setting) || !std::isfinite(*band) || !std::isfinite(*reverseArea) ||
                       *setting<=0 || *band<=0 || *reverseArea<0))) {
            stopSimulation("Invalid pressure control parameters"); return;
        }
        for(int i=0;i<(kind==2?4:3);i++) if(!std::isfinite(*c[i]) || !std::isfinite(*z[i]) || *z[i]<0) {
            stopSimulation("Invalid pressure control TLM boundary"); return;
        }
        ValveBoundary<4> boundary(c,z,kind==2 ? 4 : 3);
        if(senseWave) {
            const double dp=*senseWave-drainHead;
            // Same positive-root filter law as the flowing restriction. Current
            // C waves are available before either Q component runs.
            const double q=dp==0 ? 0 : 2*dp/(*senseZ+std::sqrt(*senseZ * *senseZ+4*drainR*std::abs(dp)));
            boundary.wave[3]=*senseWave-*senseZ*q;
        }
        const bool metered=meterSide==0 || meterSide==1;
        if(metered && (!std::isfinite(*meterArea) || *meterArea<0 || !(meterGain>0))) {
            stopSimulation("Invalid regulator meter opening"); return;
        }
        const bool closed=metered && *meterArea==0;
        const double meterR=metered && !closed ? 1/std::pow(meterGain * *meterArea,2) : 0;
        const auto solve = [&]() {
            if(closed) return 0.0;
            const double dc=boundary.wave[0]-boundary.wave[1], impedance=boundary.impedance[0]+boundary.impedance[1];
            const double py=boundary.wave[kind==3?0:kind==2?3:2]; // Evaluate the blocked active set; internal drain references A.
            double flow=0;
            if(kind>=2) {
                if(dc>0) {
                    const double resistance=*density/(2*std::pow(*coefficient * *area,2));
                    const double drainImpedance=kind==3 ? boundary.impedance[0] : 0;
                    flow=teaching_pilot_check::forwardFlow(dc,impedance,resistance,boundary.wave[2]-py,
                                                           drainImpedance,0,*ratio,*crack);
                }
                else if(dc<0) {
                    // Evaluate the blocked active set (q=0 => pB=cB). Open only when it cannot remain seated.
                    // External drain references Y; the common three-port structure references actual main return A.
                    const double unseat=*ratio*(boundary.wave[2]-py)-(boundary.wave[1]-py)-*crack;
                    if(unseat>0) {
                        const double full=through(-dc,impedance,*area,*coefficient,*density,0);
                        // For reverse flow u from B to A, pA=cA+zA*u and pB=cB-zB*u.
                        // The internal-drain poppet's net opening force per seat area is
                        // unseat-opposing*u. An intermediate lift balances that force
                        // before the full-area orifice limit. X carries no steady flow.
                        const double opposing=kind==3 ? (*ratio-1)* boundary.impedance[0]-boundary.impedance[1] : 0;
                        flow=-(opposing>0 && unseat<opposing*full ? unseat/opposing : full);
                    }
                }
            } else if(dc>0) {
                if ((kind==0 && boundary.wave[1]-py>=*setting) || (kind==1 && boundary.wave[0]-py<=*setting)) return 0.0;
                double low=0, high=through(dc,impedance,*area,*coefficient,*density,0);
                // q-F(q) is monotone: actual pA rises for the reducer and actual pP falls for the sequence valve.
                for(int i=0;i<80;i++) {
                    const double trial=(low+high)/2;
                    const double drop=meterR*trial*trial;
                    const double pp=boundary.wave[0]-boundary.impedance[0]*trial-(meterSide==0?drop:0);
                    const double pa=boundary.wave[1]+boundary.impedance[1]*trial+(meterSide==1?drop:0);
                    const double signal=kind==0 ? (*setting-(pa-py)) : ((pp-py)-*setting);
                    const double fraction=std::max(0.0,std::min(1.0,signal / *band));
                    const double law=*coefficient * *area*fraction*std::sqrt(2*std::max(0.0,pp-pa) / *density);
                    if(trial>law) high=trial; else low=trial;
                }
                flow=(low+high)/2;
            } else if(dc < -*crack && *reverseArea>0) {
                const double available=-dc-*crack;
                const double resistance=meterR+*density/(2*std::pow(*coefficient * *reverseArea,2));
                flow=-2*available/(impedance+std::sqrt(impedance*impedance+4*resistance*available));
            }
            return flow;
        };
        double flow=solve();
        if (floorPorts && boundary.release(floorPorts & 3, {{-flow,flow}}, 2,movingFloorPorts)) flow=solve();
        const double pa=boundary.pressure(0,-flow), pb=boundary.pressure(1,flow);
        HydraulicPortFault fault;
        if(metered) {
            const double portFlow=meterSide==0?-flow:flow;
            if(!closed) lastFace=(meterSide==0?pa:pb)+meterR*portFlow*std::abs(portFlow);
            else {
                // An isolated massless face retains an admissible seated pressure.
                // If a seat opens, equilibrate up to its cracking/control boundary.
                const double cutoff=boundary.wave[2]+*setting;
                if(meterSide==0) {
                    if(kind==1 || pb<cutoff) lastFace=std::min(lastFace,kind==1?std::max(pb,cutoff):pb);
                    if(*reverseArea>0) lastFace=std::max(lastFace,pb-*crack);
                } else {
                    if(kind==0 || pa>cutoff) lastFace=std::max(lastFace,kind==0?std::min(pa,cutoff):pa);
                    if(*reverseArea>0) lastFace=std::min(lastFace,pa+*crack);
                }
            }
            *facePressure=lastFace; *faceFlow=portFlow;
            fault.observe("MeterFace",lastFace,portFlow);
        }
        fault.observe(ports[0]->getName().c_str(), pa, -flow);
        fault.observe(ports[1]->getName().c_str(), pb, flow);
        for(int i=2;i<(kind==2?4:3);i++) fault.observe(ports[i]->getName().c_str(), boundary.wave[i], 0);
        if (fault.stop(*this, isTrial())) return;
        for(int i=2;i<(kind==2?4:3);i++) { *p[i]=boundary.wave[i]; *q[i]=0; }
        *p[0]=pa; *p[1]=pb; *q[0]=-flow; *q[1]=flow;
    }
};
