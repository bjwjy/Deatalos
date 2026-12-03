// Model 0.5.0: prescribed finite connectivity with a zero-storage internal
// junction for each connected group. Hopsan still owns network/time coupling.
// A two-port group uses area A directly. A larger group has sqrt(2)*A at each
// branch so two branches in series have the same declared equivalent area A.
#include "ComponentEssentials.h"
#include "teaching-implicit-node.hpp"
#include "teaching-port-diagnostic.hpp"
#include "teaching-valve-boundary.hpp"
#include "teaching-pilot-check-flow.hpp"
#include <array>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <limits>
using namespace hopsan;
class HydraulicTeachingManifold : public teaching_network::AlgebraicQ {
    const int count;
    const int numChecks;
    const char *names[10] = {"P", "A", "T", "B", "Load", "Pilot", "InA", "InB", "SenseA", "SenseB"};
    std::array<Port*,10> ports{};
    std::array<double*,10> p{}, q{}, c{}, z{};
    double *command, *travel, *area, *coefficient, *density, *positive, *neutral, *negative, *position;
    struct Check {
        double *area, *coefficient, *cracking, *ratio;
        double pressure=0;
    };
    std::array<Check,2> checks{};
    double *pilotSide, *junctionInitial;
    std::array<double*,2> loadTap{};
    std::array<int,2> tapIndex{{-1,-1}}, drainIndex{{-1,-1}};
    int portCount() const { return numChecks==2 ? 10 : numChecks==1 ? 7 : count; }
    static double through(double dc, double impedance, double resistance) {
        if (dc == 0) return 0;
        const double magnitude = 2*std::abs(dc)/(impedance+std::sqrt(impedance*impedance+4*resistance*std::abs(dc)));
        return dc < 0 ? -magnitude : magnitude;
    }
    static constexpr int firstLoad=4, singlePilot=5;

    // The ideal junction has one pressure and no storage. The forward path
    // has two series orifices plus cracking pressure. Reverse poppet lift is
    // bounded by its seat/full-open stops and the internal-drain force balance.
    void solvePilotSeries(const ValveBoundary<10>& boundary, int side, int work, int loadPort, Check &check, double pilot,
                          double resistance, std::array<double,10> &flow, bool applyPilot,
                          bool external=false, double drain=0) {
        const double load=boundary.wave[loadPort], ratio=*check.ratio, crack=*check.cracking;
        double &junctionPressure=check.pressure;
        if(work<0) {
            if(external) {
                const double assist=ratio*std::max(0.0,pilot-drain);
                junctionPressure=std::min(junctionPressure,load+std::max(0.0,crack-assist));
                if(ratio*(pilot-drain)>load-drain+crack) junctionPressure=load;
                return;
            }
            // With the spool path closed, keep the last pressure if it permits
            // zero flow. Otherwise project it onto the seated pressure interval.
            junctionPressure=std::min(junctionPressure,load+crack);
            if(applyPilot && junctionPressure>load && pilot>junctionPressure &&
               ratio*(pilot-junctionPressure)+(junctionPressure-load)>crack) {
                // The zero-volume closed spool stub equilibrates through the lifted poppet.
                junctionPressure=load;
            } else if(junctionPressure<load && ratio*(pilot-junctionPressure)>load-junctionPressure+crack) {
                junctionPressure=ratio==1 ? load : std::min(load,(ratio*pilot-load-crack)/(ratio-1));
            }
            return;
        }
        const double workWave=boundary.wave[work], workImpedance=boundary.impedance[work], loadImpedance=boundary.impedance[loadPort];
        const double checkResistance=*density/(2*std::pow(*check.coefficient * *check.area,2));
        const double seriesResistance=resistance+checkResistance, impedance=workImpedance+loadImpedance;
        double transfer=0;
        if(workWave>load) {
            if(applyPilot)
                transfer=teaching_pilot_check::forwardFlow(workWave-load,impedance,seriesResistance,
                                                           pilot-(external?drain:workWave),external?0:workImpedance,
                                                           external?0:resistance,ratio,crack);
            else
                transfer=teaching_pilot_check::openFlow(workWave-load-crack,impedance,seriesResistance);
        } else if(workWave<load) {
            const double reference=external?drain:workWave;
            const double seatedForce=ratio*(pilot-reference)-(load-reference)-crack;
            if(seatedForce>0) {
                const double full=through(load-workWave,impedance,seriesResistance);
                const double linear=loadImpedance-(ratio-1)*workImpedance;
                const double quadratic=(ratio-1)*resistance;
                double reverse=full;
                if(!external && seatedForce+full*(linear-quadratic*full)<0) {
                    // Force is positive at zero flow and negative at full lift.
                    // The positive root gives the flow at an intermediate lift.
                    double low=0, high=full;
                    for(int i=0;i<52;i++) {
                        const double trial=(low+high)*.5;
                        if(seatedForce+trial*(linear-quadratic*trial)>0) low=trial;
                        else high=trial;
                    }
                    reverse=(low+high)*.5;
                }
                transfer=-reverse;
            }
        }
        junctionPressure=workWave-workImpedance*transfer-resistance*transfer*std::abs(transfer);
        flow[work]=-transfer;
        flow[side]=transfer;
        flow[loadPort]=transfer;
    }
    double returnFilterR=0;
    int returnCheckDirection=0;
    double returnCheckCrack=0, lastCheckFace=0, initialCheckFace=0;
    Port *lineFace=nullptr;
    double *linePressure=nullptr,*lineFlow=nullptr;
    double *returnFacePressure=nullptr,*returnMidPressure=nullptr;
    std::array<double*,2> workFacePressure{};
    int floorPorts=0, movingFloorPorts=0;
    std::array<double,3> lineR{}, meterGain{}, outBypass{}, inBypass{};
    std::array<double*,3> meterArea{};
    std::array<Port*,3> face{};
    std::array<double*,3> facePressure{}, faceFlow{};
public:
    bool differentialLaw() const override { return numChecks == 0; }
    explicit HydraulicTeachingManifold(int n, int checksInSeries=0) : count(n), numChecks(checksInSeries) {}
    static Component *Creator2() { return new HydraulicTeachingManifold(2); }
    static Component *Creator3() { return new HydraulicTeachingManifold(3); }
    static Component *Creator4() { return new HydraulicTeachingManifold(4); }
    static Component *Creator5() { return new HydraulicTeachingManifold(5); }
    static Component *CreatorPilotSeries() { return new HydraulicTeachingManifold(4,1); }
    static Component *CreatorPilotLockPair() { return new HydraulicTeachingManifold(4,2); }
    void configure() {
        rememberHistory(&checks[0].pressure); rememberHistory(&checks[1].pressure); rememberHistory(&lastCheckFace);
        addConstant("movingFloorPorts","Ports with a moving inventory at zero valve flow","",0,movingFloorPorts);
        addConstant("floorPorts","Main ports connected to an equivalent oil inventory","",0,floorPorts);
        if (!numChecks && count==4) for(int k=0;k<3;k++) {
            addConstant(k==2?"lineRT":k?"lineRB":"lineRA","Series work-pipe resistance","",0.0,lineR[k]);
            addConstant(k==2?"meterGainT":k?"meterGainB":"meterGainA","Meter coefficient times sqrt(2/density)","",0.0,meterGain[k]);
            addConstant(k==2?"outBypassT":k?"outBypassB":"outBypassA","Bypass open towards load","m^2",0.0,outBypass[k]);
            addConstant(k==2?"inBypassT":k?"inBypassB":"inBypassA","Bypass open towards spool","m^2",0.0,inBypass[k]);
            addInputVariable(k==2?"meterT":k?"meterB":"meterA","Bidirectional metering area","m^2",0.0,&meterArea[k]);
            if(k<2) addOutputVariable(k?"workFaceBPressure":"workFaceAPressure","Work pressure on spool side of series element","Pa",1e5,&workFacePressure[k]);
            face[k]=addPowerPort(k==2?"FaceT":k?"FaceB":"FaceA","NodeHydraulic","",Port::NotRequired);
        }
        if (!numChecks && count==4) {
            addConstant("returnCheckDirection","Allowed flow from spool to outlet (+1) or to spool (-1)","",0,returnCheckDirection);
            addConstant("returnCheckCrack","Return check cracking differential","Pa",0.0,returnCheckCrack);
            addConstant("returnCheckInitial","Initial trapped return pressure","Pa",1e5,initialCheckFace);
            lineFace=addPowerPort("FaceReturnLine","NodeHydraulic","",Port::NotRequired);
            addConstant("returnFilterR","Series quadratic loss on return","",0.0,returnFilterR);
            addOutputVariable("returnFacePressure","Pressure upstream of the return restrictions","Pa",1e5,&returnFacePressure);
            addOutputVariable("returnMidPressure","Pressure immediately upstream of the return filter","Pa",1e5,&returnMidPressure);
        }
        const int portCount=this->portCount();
        for (int i=0;i<portCount;i++) {
            const bool readback=numChecks && (i==1 || i==3);
            const char *name=!numChecks && i==4 ? "R" : names[i];
            if(numChecks==1 && i==6) name="Drain";
            if(numChecks==2 && (i==4 || i==5)) name=i==firstLoad?"LoadA":"LoadB";
            ports[i]=addPowerPort(name,"NodeHydraulic","",(readback || i>=6)?Port::NotRequired:Port::Required);
        }
        addInputVariable("in","Prescribed quasistatic spool position","m",0,&command);
        addInputVariable("travel","Commanded end position","m",.0003,&travel);
        addInputVariable("area","Equivalent two-port opening area","m^2",1e-5,&area);
        addInputVariable("Cq","Discharge coefficient","",.67,&coefficient);
        addInputVariable("rho","Oil density","kg/m^3",870,&density);
        addInputVariable("positive","Positive connectivity mask","",0,&positive);
        addInputVariable("neutral","Middle connectivity mask","",0,&neutral);
        addInputVariable("negative","Negative connectivity mask","",0,&negative);
        addOutputVariable("xv","Prescribed position; no spool inertia","m",0,&position);
        if(numChecks==1)
            addInputVariable("pilotSide","Internal work port index (A=1, B=3)","",3,&pilotSide);
        if(numChecks)
            addInputVariable("junctionInitial","Initial pressure of blocked ideal junction","Pa",1e5,&junctionInitial);
        for(int i=0;i<numChecks;i++) {
            auto &check=checks[i];
            if(numChecks==2) {
                addConstant(i?"tapIndexB":"tapIndex","Actual pilot pressure port","",-1,tapIndex[i]);
                addConstant(i?"drainIndexB":"drainIndex","External drain pressure port, or internal drain","",-1,drainIndex[i]);
            }
            if (numChecks==2) addInputVariable(i?"pilotLoadB":"pilotLoad","Pilot senses the opposite load port","",0,&loadTap[i]);
            addInputVariable(i?"checkAreaB":"checkArea","Full pilot check opening","m^2",1e-5,&check.area);
            addInputVariable(i?"checkCqB":"checkCq","Pilot check discharge coefficient","",.67,&check.coefficient);
            addInputVariable(i?"checkCrackB":"checkCrack","Pilot check cracking differential","Pa",1e5,&check.cracking);
            addInputVariable(i?"pilotRatioB":"pilotRatio","Pilot to seat area ratio","",3,&check.ratio);
        }
    }
    void initialize() {
        for (int i=0;i<portCount();i++) {
            p[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::Pressure);
            q[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::Flow);
            c[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::WaveVariable);
            z[i]=getSafeNodeDataPtr(ports[i],NodeHydraulic::CharImpedance);
        }
        for(int k=0;k<3;k++) if(face[k]) {
            facePressure[k]=getSafeNodeDataPtr(face[k],NodeHydraulic::Pressure);
            faceFlow[k]=getSafeNodeDataPtr(face[k],NodeHydraulic::Flow);
        }
        if(lineFace){
            linePressure=getSafeNodeDataPtr(lineFace,NodeHydraulic::Pressure);
            lineFlow=getSafeNodeDataPtr(lineFace,NodeHydraulic::Flow);
            lastCheckFace=initialCheckFace;
        }
        if (numChecks==2) {
            if ((tapIndex[0]<0)!=(tapIndex[1]<0)) {stopSimulation("Incomplete pilot tap mapping");return;}
            for(int k=0;k<2;k++) {
                const int tap=tapIndex[k], drain=drainIndex[k];
                const bool validTap=tap==-1 || tap==1 || tap==3 || tap==4 || tap==5 || tap==8+k;
                const bool validDrain=drain==-1 || (tap>=0 && (drain==2 || drain==4 || drain==5));
                if (!validTap || !validDrain || ports[8+k]->isConnected()!=(tap==8+k) ||
                    (tap<0 && ports[6+k]->isConnected())) {
                    stopSimulation("Invalid pilot or drain tap connection");return;
                }
            }
        }
        for(int i=0;i<numChecks;i++) checks[i].pressure=*junctionInitial;
        simulateOneTimestep();
    }
    void calculate() override {
        if (!std::isfinite(*command) || !std::isfinite(*travel) || !std::isfinite(*area) ||
            !std::isfinite(*coefficient) || !std::isfinite(*density) || *travel<=0 || *area<=0 || *coefficient<=0 || *density<=0) {
            stopSimulation("Invalid manifold valve input"); return;
        }
        std::array<int,2> sides{{1,3}}, work{{-1,-1}};
        if(numChecks==1) {
            if((*pilotSide!=1 && *pilotSide!=3) || !ports[4-static_cast<int>(*pilotSide)]->isConnected()) {
                stopSimulation("Invalid pilot series port connection"); return;
            }
            sides[0]=static_cast<int>(*pilotSide);
        }
        std::array<int,10> checkIndex; checkIndex.fill(-1);
        for(int k=0;k<numChecks;k++) {
            const auto &check=checks[k];
            const bool separateInlet=numChecks==2 && ports[6+k]->isConnected();
            if(ports[sides[k]]->isConnected()!=separateInlet || !std::isfinite(*check.area) || *check.area<=0 ||
               !std::isfinite(*check.coefficient) || *check.coefficient<=0 || !std::isfinite(*check.cracking) ||
               *check.cracking<0 || !std::isfinite(*check.ratio) || *check.ratio<1 || !std::isfinite(check.pressure)) {
                stopSimulation("Invalid pilot series valve parameters or connection"); return;
            }
            if(!separateInlet) checkIndex[sides[k]]=k;
        }
        const int portCount=this->portCount();
        for(int i=0;i<portCount;i++) if(checkIndex[i]<0 && (!std::isfinite(*c[i]) || !std::isfinite(*z[i]) || *z[i]<0)) {
            stopSimulation("Invalid manifold TLM boundary"); return;
        }
        const double raw= *command > .5*(*travel) ? *positive : *command < -.5*(*travel) ? *negative : *neutral;
        if (!std::isfinite(raw) || raw<0 || raw>1023 || std::floor(raw)!=raw) {
            stopSimulation("Invalid manifold connectivity mask"); return;
        }
        const int mask=static_cast<int>(raw);
        std::array<int,5> group{{0,1,2,3,4}};
        int bit=0;
        for(int a=0;a<5;a++) for(int b=a+1;b<5;b++,bit++) if(mask & (1<<bit)) {
            if(a>=count || b>=count) {stopSimulation("Manifold path outside available ports");return;}
            const int from=group[b], to=group[a];
            for(int i=0;i<count;i++) if(group[i]==from) group[i]=to;
        }
        ValveBoundary<10> boundary(c,z,portCount);
        const std::array<double,2> initialJunction{{checks[0].pressure,checks[1].pressure}};
        for (int attempt=0; attempt<2; ++attempt) {
            std::array<double,10> flow{};
            std::array<double,3> seriesQuadratic{}, blockedHead{};
            std::array<bool,3> blocked{};
            const double resistance=*density/(2*std::pow(*coefficient * *area,2));
            for(int root=0;root<count;root++) {
                std::array<int,5> members{};
                int n=0;
                for(int i=0;i<count;i++) if(group[i]==root) members[n++]=i;
                int branch=-1;
                for(int k=0;k<numChecks;k++) if(checkIndex[sides[k]]>=0 && group[sides[k]]==root) branch=k;
                if(branch>=0) {
                    if(n>2) {stopSimulation("Pilot series requires a two-port spool path");return;}
                    const int peer=n==2 ? (members[0]==sides[branch]?members[1]:members[0]) : -1;
                    if(peer>=0 && checkIndex[peer]>=0) {stopSimulation("Cross-connected lock work ports");return;}
                    work[branch]=peer;
                    continue;
                }
                if(n<2) continue;
                if(n==2) {
                    const int a=members[0],b=members[1];
                    double dc=boundary.wave[a]==*c[a] && boundary.wave[b]==*c[b]
                        ? waveDifference(c[a],c[b]) : boundary.wave[a]-boundary.wave[b];
                    double linear=boundary.impedance[a]+boundary.impedance[b], quadratic=resistance+((a==2||b==2)?returnFilterR:0);
                    if(returnCheckDirection && (a==2 || b==2)){
                        const double sign=(b==2?1:-1)*returnCheckDirection;
                        if(sign*dc<=returnCheckCrack){
                            blocked[2]=true;
                            blockedHead[2]=boundary.wave[a==2?b:a];
                        }else dc-=sign*returnCheckCrack;
                    }
                    for(int k=0;k<3;k++) {
                        const int side=k==2?2:k?3:1;
                        if(side!=a && side!=b) continue;
                        linear+=lineR[k];
                        if(meterGain[k]==0) continue;
                        const bool delivers=side==b ? dc>0 : dc<0;
                        const double opening=*meterArea[k]+(delivers?outBypass[k]:inBypass[k]);
                        if(!std::isfinite(opening) || *meterArea[k]<0) {stopSimulation("Invalid series meter area");return;}
                        if(opening==0) {blocked[k]=true;blockedHead[k]=boundary.wave[side==a?b:a];}
                        else {
                            seriesQuadratic[k]=1/std::pow(meterGain[k]*opening,2);
                            quadratic+=seriesQuadratic[k];
                        }
                    }
                    const bool sealed=(blocked[0] && (a==1||b==1)) || (blocked[1] && (a==3||b==3)) || (blocked[2] && (a==2||b==2));
                    const double value=sealed ? 0 : through(dc,linear,quadratic);
                    flow[a]=-value; flow[b]=value;
                    continue;
                }
                double low=std::numeric_limits<double>::infinity(), high=-low;
                for(int k=0;k<n;k++) {low=std::min(low,boundary.wave[members[k]]);high=std::max(high,boundary.wave[members[k]]);}
                double bestResidual=std::numeric_limits<double>::infinity(), bestPressure=low;
                // Scalar local mass balance is strictly monotone. Bisection brackets
                // only this valve's internal pressure, never the application network.
                for(int iteration=0;iteration<100;iteration++) {
                    const double middle=low+(high-low)*.5;
                    double sum=0;
                    for(int k=0;k<n;k++) {const int i=members[k];sum+=through(middle-boundary.wave[i],boundary.impedance[i],resistance*.5);}
                    if(std::abs(sum)<bestResidual) {bestResidual=std::abs(sum);bestPressure=middle;}
                    if (middle==low || middle==high) break;
                    if(sum>0) high=middle; else low=middle;
                }
                // Near a zero-flow branch, one ulp of absolute pressure can
                // change sqrt(dp) by more than the flow budget. Bisect the
                // pressure offset around the nearest characteristic instead.
                double origin=boundary.wave[members[0]];
                for(int k=1;k<n;k++) if(std::abs(boundary.wave[members[k]]-bestPressure)<std::abs(origin-bestPressure))
                    origin=boundary.wave[members[k]];
                low-=origin; high-=origin;
                double offset=bestPressure-origin;
                for(int iteration=0;iteration<80 && high>low;iteration++) {
                    const double mid=low+(high-low)*.5;
                    if(mid==low || mid==high) break;
                    double residual=0;
                    for(int k=0;k<n;k++) {
                        const int i=members[k];
                        residual+=through(mid-(boundary.wave[i]-origin),boundary.impedance[i],resistance*.5);
                    }
                    if(std::abs(residual)<bestResidual) {bestResidual=std::abs(residual);offset=mid;}
                    if(residual==0) break;
                    if(residual>0) high=mid; else low=mid;
                }
                double sum=0, magnitude=0;
                for(int k=0;k<n;k++) {
                    const int i=members[k];
                    flow[i]=through(offset-(boundary.wave[i]-origin),boundary.impedance[i],resistance*.5);
                    sum+=flow[i];magnitude+=std::abs(flow[i]);
                }
                if(!std::isfinite(sum) || std::abs(sum)>1e-12+1e-9*magnitude) {
                    std::ostringstream detail;
                    detail.precision(17);
                    detail << "Manifold internal mass balance did not converge: sum="<<sum<<" budget="<<(1e-12+1e-9*magnitude)<<" p="<<bestPressure<<" R="<<resistance*.5;
                    for(int k=0;k<n;k++){ const int i=members[k];detail<<" "<<names[i]<<"="<<boundary.wave[i]<<","<<boundary.impedance[i]<<","<<flow[i];}
                    stopSimulation(detail.str().c_str());return;
                }
            }
            if(numChecks==1)
                solvePilotSeries(boundary,sides[0],work[0],firstLoad,checks[0],boundary.wave[singlePilot],resistance,flow,true,ports[6]->isConnected(),boundary.wave[6]);
            const bool explicitTaps=numChecks==2 && tapIndex[0]>=0 && tapIndex[1]>=0;
            if(numChecks==2 && (explicitTaps || *loadTap[0] || *loadTap[1])) {
                std::array<double,2> pilot;
                std::array<double,2> drain{};
                const auto pressureAt=[&](int i) {
                    return checkIndex[i]>=0 ? checks[checkIndex[i]].pressure : boundary.pressure(i,flow[i]);
                };
                for(int k=0;k<2;k++) {
                    pilot[k]=explicitTaps ? pressureAt(tapIndex[k]) :
                        (*loadTap[k] ? boundary.wave[firstLoad+1-k] : initialJunction[1-k]);
                    if(drainIndex[k]>=0) drain[k]=pressureAt(drainIndex[k]);
                }
                // Solve both force balances using pressures from this substep.
                // Restore trapped pressures for each trial so iteration cannot
                // move a closed stub or integrate the poppet state repeatedly.
                bool converged=false;
                for(int iteration=0;iteration<96;iteration++) {
                    for(int k=0;k<2;k++) {
                        checks[k].pressure=initialJunction[k];
                        const bool separate=ports[6+k]->isConnected();
                        const int inlet=separate?6+k:work[k];
                        const bool selfPilot=tapIndex[k]==sides[k] && drainIndex[k]<0;
                        // A real pipe end owns its original volume and individual
                        // power connections. Only the unconnected series stubs
                        // use the combined spool/check resistance.
                        const double spoolFlow=flow[sides[k]];
                        solvePilotSeries(boundary,sides[k],inlet,firstLoad+k,checks[k],selfPilot?0:pilot[k],
                                         separate?0:resistance,flow,!selfPilot,drainIndex[k]>=0,drain[k]);
                        if(separate) flow[sides[k]]=spoolFlow;
                    }
                    converged=true;
                    for(int k=0;k<2;k++) {
                        const int other=firstLoad+1-k;
                        const double next=explicitTaps ? pressureAt(tapIndex[k]) :
                            (*loadTap[k] ? boundary.wave[other]+boundary.impedance[other]*flow[other] : checks[1-k].pressure);
                        if(!std::isfinite(next)) {stopSimulation("Nonfinite pilot feedback");return;}
                        if(std::abs(next-pilot[k])>1e-7+1e-13*std::abs(next)) converged=false;
                        pilot[k]=.5*(next+pilot[k]);
                        if(drainIndex[k]>=0) {
                            const double nextDrain=pressureAt(drainIndex[k]);
                            if(!std::isfinite(nextDrain)) {stopSimulation("Nonfinite drain feedback");return;}
                            if(std::abs(nextDrain-drain[k])>1e-7+1e-13*std::abs(nextDrain)) converged=false;
                            drain[k]=.5*(nextDrain+drain[k]);
                        }
                    }
                    if(converged) break;
                }
                if(!converged) {stopSimulation("Pilot pressure coupling did not converge");return;}
            } else if(numChecks==2) {
                // First evaluate both seated/free-forward branches. A reverse-flowing
                // poppet requires its opposite junction to be higher than its own.
                // Only the lower branch sees a positive pilot differential. Reverse
                // transfer cannot raise it above the pilot; forward assist lowers it.
                // In either direction the other branch stays on its passive solution.
                for(int k=0;k<2;k++) {
                    const double seated=work[k]>=0 ? boundary.wave[work[k]] :
                        std::min(checks[k].pressure,boundary.wave[firstLoad+k]+*checks[k].cracking);
                    solvePilotSeries(boundary,sides[k],work[k],firstLoad+k,checks[k],seated,resistance,flow,false);
                }
                const int lower=checks[0].pressure<=checks[1].pressure ? 0 : 1;
                solvePilotSeries(boundary,sides[lower],work[lower],firstLoad+lower,checks[lower],
                                 checks[1-lower].pressure,resistance,flow,true);
            }
            if (attempt==0 && floorPorts && boundary.release(floorPorts,flow,portCount,movingFloorPorts)) {
                for (int k=0;k<numChecks;++k) checks[k].pressure=initialJunction[k];
                continue;
            }
            HydraulicPortFault fault;
            std::array<double,10> pressures{};
            for(int i=0;i<portCount;i++) {
                const double pressure=checkIndex[i]>=0 ? checks[checkIndex[i]].pressure : boundary.wave[i]+boundary.impedance[i]*flow[i];
                pressures[i]=pressure;
                fault.observe(ports[i]->getName().c_str(), pressure, flow[i]);
            }
            for(int k=0;k<3;k++) if(face[k] && (lineR[k]>0 || meterGain[k]>0 || (k==2 && returnFilterR>0))) {
                const int side=k==2?2:k?3:1;
                if(meterGain[k]>0 && *meterArea[k]==0 && !blocked[k] && flow[side]==0 && inBypass[k]==0 && outBypass[k]==0) {
                    *faceFlow[k]=0; continue; // closed on both sides: retain trapped pressure
                }
                *facePressure[k]=blocked[k] ? blockedHead[k] : pressures[side]+flow[side]*(lineR[k]+(seriesQuadratic[k]+(k==2?returnFilterR:0))*std::abs(flow[side]));
                if(k==2 && returnCheckDirection){
                    if(flow[side]!=0) *facePressure[k]+=returnCheckDirection*returnCheckCrack;
                    else if(!blocked[k]){
                        const double seat=pressures[side]+returnCheckDirection*returnCheckCrack;
                        *facePressure[k]=returnCheckDirection>0?std::min(lastCheckFace,seat):std::max(lastCheckFace,seat);
                    }
                    lastCheckFace=*facePressure[k];
                }
                *faceFlow[k]=flow[side];
                fault.observe(k==2?"FaceT":k?"FaceB":"FaceA",*facePressure[k],flow[side]);
            }
            if(linePressure){
                *lineFlow=flow[2];
                *linePressure=pressures[2]+flow[2]*(lineR[2]+returnFilterR*std::abs(flow[2]));
            }
            if (fault.stop(*this, isTrial())) return;
            for(int i=0;i<portCount;i++) {*q[i]=flow[i];*p[i]=pressures[i];}
            for(int k=0;k<2;k++) if(workFacePressure[k])
                *workFacePressure[k]=(lineR[k]>0 || meterGain[k]>0)?*facePressure[k]:pressures[k?3:1];
            if(returnFacePressure){
                *returnFacePressure=(lineR[2]>0 || meterGain[2]>0 || returnFilterR>0)?*facePressure[2]:pressures[2];
                *returnMidPressure=*linePressure;
            }
            *position=*command;
            return;
        }
    }
};
