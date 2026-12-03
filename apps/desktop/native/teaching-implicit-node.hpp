#pragma once
#include "ComponentEssentials.h"
#include "teaching-port-diagnostic.hpp"
#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <memory>
#include <vector>

// The C ports below are one-pressure hydraulic nodes. Q components retain their
// constitutive equations and public readbacks. Before committing the first Q
// of a timestep, solve continuity and any physical compliance simultaneously.
namespace teaching_network {
using namespace hopsan;
class Network;
class AlgebraicQ : public ComponentQ {
    friend class Network;
    std::weak_ptr<Network> network;
    std::vector<double*> outputs, history;
    std::vector<double> saved, previous;
    bool trial=false, valid=true;
protected:
    double waveDifference(double *a, double *b) const;
    bool isTrial() const { return trial; }
    virtual void calculate()=0;
    void rememberHistory(double *value) { history.push_back(value); }
public:
    void stopSimulation(const HString &reason) {
        if (trial) valid=false; else ComponentQ::stopSimulation(reason);
    }
    virtual bool differentialLaw() const { return false; }
    void attach(const std::shared_ptr<Network>& group) { network=group; outputs.clear(); }
    void snapshot() {
        if (outputs.empty()) for (const auto &name:getPortNames()) {
            Port *p=getPort(name);
            if (p->getPortType()==PowerPortType && p->getNodeType()=="NodeHydraulic") {
                outputs.push_back(p->getNodeDataPtr(NodeHydraulic::Pressure));
                outputs.push_back(p->getNodeDataPtr(NodeHydraulic::Flow));
            } else if (p->getPortType()==WritePortType && p->getNodeType()=="NodeSignal") {
                outputs.push_back(p->getNodeDataPtr(NodeSignal::Value));
            }
        }
        saved.clear(); for (auto *p:outputs) saved.push_back(*p);
        previous.clear(); for (auto *p:history) previous.push_back(*p);
    }
    bool evaluate() {
        restore();
        trial=true;
        valid=true;
        calculate();
        trial=false;
        return valid;
    }
    void restore() {
        for (size_t i=0;i<outputs.size();i++) *outputs[i]=saved[i];
        for (size_t i=0;i<history.size();i++) *history[i]=previous[i];
    }
    void simulateOneTimestep() override;
};
struct Terminal { double *wave, *flow; };
struct Balance {
    std::vector<Terminal> faces;
    double compliance=0, volume=0, signedHead=0, previousOffset=0, timestep=0;
    double *cavity=nullptr;
    bool monitor=false, initialBalance=false;
    Component *owner=nullptr;
    void publish(double head) const {
        for (const auto &t:faces) *t.wave=std::max(0.0,head);
    }
};
class Network {
    using Vec=std::vector<double>;
    std::vector<Balance*> nodes;
    std::vector<AlgebraicQ*> laws;
    bool pending=false, initialized=false;
    bool initialRequested=false, initialSolve=false;
    std::vector<AlgebraicQ*> ready;
    bool relativePressures=false;
    double datum=0;
    std::map<const double*,double> offsets;

    // Retain small pressure differences without subtracting two rounded
    // absolute heads. Public port pressure and all domain checks remain absolute.
    void publish(const Vec &x) {
        for (size_t i=0;i<x.size();i++) {
            const Balance &node=*nodes[i];
            node.publish(datum+x[i]);
            if (relativePressures) for (const auto &face:node.faces) offsets[face.wave]=std::max(-datum,x[i]);
        }
    }
    bool residual(const Vec& x, Vec& f) {
        publish(x);
        for (auto *law:laws) if (!law->evaluate()) return false;
        for (size_t i=0;i<x.size();i++) {
            const Balance &n=*nodes[i];
            double q=0;
            for (const auto &t:n.faces) q+=*t.flow;
            f[i]=(initialSolve && n.volume>0 ? 0 : q)-n.compliance*(x[i]-n.previousOffset)/n.timestep;
            if (!std::isfinite(f[i])) return false;
        }
        return true;
    }
    static double norm(const Vec& f) {
        double largest=0; for (double v:f) largest=std::max(largest,std::abs(v));
        return largest;
    }
    static bool eliminate(std::vector<Vec>& a, Vec& rhs) {
        const size_t count=rhs.size();
        for (size_t i=0;i<count;i++) {
            size_t pivot=i;
            for (size_t k=i+1;k<count;k++) if (std::abs(a[k][i])>std::abs(a[pivot][i])) pivot=k;
            if (std::abs(a[pivot][i])<1e-25) {
                // A sealed massless node has no unique pressure; retain its
                // previous value if its continuity equation is already met.
                if (std::abs(rhs[i])>1e-13) return false;
                a[i][i]=1; rhs[i]=0; pivot=i;
            }
            std::swap(a[i],a[pivot]); std::swap(rhs[i],rhs[pivot]);
            for (size_t j=i+1;j<count;j++) {
                const double factor=a[j][i]/a[i][i];
                for (size_t k=i+1;k<count;k++) a[j][k]-=factor*a[i][k];
                rhs[j]-=factor*rhs[i];
            }
        }
        for (size_t back=count;back>0;back--) {
            const size_t i=back-1;
            for (size_t j=i+1;j<count;j++) rhs[i]-=a[i][j]*rhs[j];
            rhs[i]/=a[i][i];
        }
        return true;
    }
    // At a seated orifice the derivative is one-sided. Bracket each local
    // balance to enter the correct active set before taking another Newton step.
    bool balanceCoordinates(Vec& x) {
        Vec f(x.size());
        for (size_t i=0;i<x.size();i++) {
            if (!residual(x,f)) return false;
            if (std::abs(f[i])<=2e-13) continue;
            const double start=x[i], sign=f[i]>0?1:-1;
            double radius=std::max(1000.0,std::abs(start)*.1), lo=start,hi=start;
            bool bracket=false;
            for (int j=0;j<40;j++,radius*=2) {
                double candidate=start+sign*radius;
                if (nodes[i]->compliance==0) candidate=std::max(-datum,candidate);
                x[i]=candidate;
                if (!residual(x,f)) {x[i]=start;break;}
                if (sign*f[i]<=0) {lo=std::min(start,candidate);hi=std::max(start,candidate);bracket=true;break;}
                if(candidate==-datum && sign<0) break;
            }
            if (!bracket) {x[i]=start;continue;}
            for(int j=0;j<100;j++) {
                x[i]=lo+(hi-lo)*.5;
                if (!residual(x,f)) return false;
                if (std::abs(f[i])<=2e-13 || x[i]==lo || x[i]==hi) break;
                if(f[i]>0) lo=x[i]; else hi=x[i];
            }
        }
        return true;
    }
    bool solve(Vec& x) {
        const size_t count=x.size();
        Vec f(count), shifted(count), trial(count), delta(count);
        std::vector<Vec> jac(count,Vec(count));

        for (int iter=0;iter<60;iter++) {
            if (!residual(x,f)) return false;
            const double error=norm(f);

            if (error<=2e-13) return true;
            for (size_t k=0;k<count;k++) {
                trial=x;
                const double coarse=std::max(1e-5,std::abs(x[k])*1e-10);
                const double ulp=std::nextafter(x[k],std::numeric_limits<double>::infinity())-x[k];
                // Near a closed orifice, a coarse pressure probe can cross the square-root cusp.
                const double d=iter < 4 ? coarse : std::max(1e-12,4*ulp);
                trial[k]+=d;
                if (!residual(trial,shifted)) return false;
                for (size_t i=0;i<count;i++) jac[i][k]=(shifted[i]-f[i])/(trial[k]-x[k]);
            }
            for (size_t i=0;i<count;i++) delta[i]=-f[i];
            if (!eliminate(jac,delta)) { if (!balanceCoordinates(x)) return false; continue; }
            bool improved=false;
            for (double step=1;step>=1.0/65536;step*=0.5) {
                for (size_t i=0;i<count;i++) {
                    trial[i]=x[i]+step*delta[i];
                    if (nodes[i]->compliance==0) trial[i]=std::max(-datum,trial[i]);
                }
                if (residual(trial,shifted) && norm(shifted) <= (1 - 0.1*step)*error) {
                    x.swap(trial); improved=true; break;
                }
            }

            if (!improved && !balanceCoordinates(x)) return false;
        }

        return residual(x,f) && norm(f)<=2e-13;
    }
public:
    double difference(double *a, double *b) const {
        if (!relativePressures) return *a-*b;
        const auto first=offsets.find(a), second=offsets.find(b);
        return (first==offsets.end()?*a-datum:first->second) - (second==offsets.end()?*b-datum:second->second);
    }
    void add(Balance *node) { nodes.push_back(node); initialRequested |= node->initialBalance; }
    void bind(AlgebraicQ *q) {
        if(std::find(laws.begin(),laws.end(),q)==laws.end()) laws.push_back(q);
    }
    void update(AlgebraicQ *q) {
        if (initialRequested && !initialized) {
            // All port pointers must be bound before evaluating any trial law.
            if (std::find(ready.begin(),ready.end(),q)==ready.end()) ready.push_back(q);
            if (ready.size()!=laws.size()) return;
            pending=true;
            initialSolve=true;
            const bool ok=advance();
            initialSolve=false;
            if (ok) for (auto *law:laws) law->calculate();
        } else if (advance()) q->calculate();
    }
    void prepare() { pending=true; }
    bool advance() {
        if (!pending) return true;
        pending=false;
        if (!initialized) {
            relativePressures=std::all_of(laws.begin(),laws.end(),[](AlgebraicQ *q){return q->differentialLaw();});
            if (relativePressures) datum=nodes.front()->signedHead;
            for (auto *n:nodes) n->previousOffset=n->signedHead-datum;
            initialized=true;
        }
        Vec previous;
        for (auto *n:nodes) previous.push_back(n->previousOffset);
        Vec x=previous;
        for (auto *q:laws) q->snapshot();
        bool ok=solve(x);
        if (!ok && relativePressures) {
            // At a nearly seated orifice, a common pressure far from the original
            // datum can round away its tiny drop. Translate all unknowns and
            // inventories together, preserving their heads and residual tolerance.
            Vec f(x.size());
            if (residual(x,f)) {
                size_t worst=0;
                for (size_t i=1;i<f.size();i++) if (std::abs(f[i])>std::abs(f[worst])) worst=i;
                const double newDatum=datum+x[worst], shift=newDatum-datum;
                if (std::isfinite(newDatum) && shift!=0) {
                    datum=newDatum;
                    for (size_t i=0;i<x.size();i++) {
                        x[i]-=shift;
                        previous[i]-=shift;
                        nodes[i]->previousOffset=previous[i];
                    }
                    ok=solve(x);
                }
            }
        }
        for (auto *q:laws) q->restore();
        if (!ok) {
            publish(previous);
            Vec f(x.size()); const bool measured=residual(x,f);
            for (auto *q:laws) q->restore();
            publish(previous);
            std::ostringstream diagnostic; diagnostic<<std::setprecision(17)<<"Implicit hydraulic node continuity solve failed";
            if(measured) for(size_t i=0;i<nodes.size();i++) diagnostic<<" "<<nodes[i]->owner->getName().c_str()<<" p="<<(datum+x[i])<<" residual_m3_s="<<f[i];
            nodes.front()->owner->stopSimulation(diagnostic.str().c_str()); return false;
        }
        for (size_t i=0;i<x.size();i++) {
            Balance &n=*nodes[i];
            const double head=datum+x[i];
            const double inventory=n.compliance*head;
            HydraulicPortFault fault;
            if (n.monitor && n.volume>0) fault.observe("P1",head,0,0,true);
            if (fault.stop(*n.owner) || (n.volume>0 && exhaustedOilVolume(*n.owner,"H",inventory,n.volume))) {
                publish(previous);
                return false;
            }
        }
        // Commit inventories together after every face has passed its domain checks.
        for (size_t i=0;i<x.size();i++) {
            Balance &n=*nodes[i];
            n.previousOffset=x[i];
            n.signedHead=datum+x[i];
            *n.cavity=std::max(0.0,-n.compliance*n.signedHead);
        }
        publish(x);
        return true;
    }
};
inline double AlgebraicQ::waveDifference(double *a, double *b) const {
    auto group=network.lock();
    return group ? group->difference(a,b) : *a-*b;
}
inline void AlgebraicQ::simulateOneTimestep() {
    auto n=network.lock();
    if (n) n->update(this); else calculate();
}
class ImplicitNode : public ComponentC {
    Port *port=nullptr;
    Balance state;
    double initial,bulk;
    int groupIndex=0;
    using GroupKey=std::pair<ComponentSystem*,int>;
    std::shared_ptr<Network> network;
    // The host runs each independent system on one thread. Weak ownership
    // also separates simultaneously resident systems and reset/replay runs.
    static std::map<GroupKey,std::weak_ptr<Network>>& groups() {
        static thread_local std::map<GroupKey,std::weak_ptr<Network>> values; return values;
    }
public:
    static Component* Creator() { return new ImplicitNode; }
    void configure() override {
        port=addPowerMultiPort("P1","NodeHydraulic");
        addConstant("group","Connected set of pressure unknowns","",0,groupIndex);
        addConstant("V","Physical oil volume (zero at an ideal junction)","m^3",0.0,state.volume);
        addConstant("bulk","Bulk modulus","Pa",1e9,bulk);
        addConstant("initial","Initial head","Pa",1e5,initial);
        addConstant("initialBalance","Balance ideal node flows at initialization","",false,state.initialBalance);
        addConstant("stopAtFloor","Single phase pressure domain","",false,state.monitor);
        addOutputVariable("cavity","Equivalent cavity volume","m^3",0,&state.cavity);
    }
    void initialize() override {
        if (!(state.volume>=0 && bulk>0 && initial>=0 && std::isfinite(initial))) {stopSimulation("Invalid implicit hydraulic node");return;}
        state.owner=this; state.compliance=state.volume/bulk; state.signedHead=initial; state.timestep=mTimestep; *state.cavity=0;
        auto &weak=groups()[{getSystemParent(),groupIndex}]; network=weak.lock();
        if (!network) {network=std::make_shared<Network>();weak=network;}
        network->add(&state); state.faces.clear();
        for (size_t i=0;i<port->getNumPorts();i++) {
            state.faces.push_back({getSafeMultiPortNodeDataPtr(port,i,NodeHydraulic::WaveVariable),
                                   getSafeMultiPortNodeDataPtr(port,i,NodeHydraulic::Flow)});
            *getSafeMultiPortNodeDataPtr(port,i,NodeHydraulic::CharImpedance)=0;
            *getSafeMultiPortNodeDataPtr(port,i,NodeHydraulic::Pressure)=initial;
            bool found=false;
            for(auto *other:port->getConnectedPorts(static_cast<int>(i))) {
                auto *law=dynamic_cast<AlgebraicQ*>(other->getComponent());
                if (law) {network->bind(law);law->attach(network);found=true;}
            }
            if (!found) {stopSimulation("Implicit node requires a local algebraic flow law");return;}
        }
        state.publish(initial);
    }
    void simulateOneTimestep() override { network->prepare(); }
    void finalize() override {
        network.reset();
        auto &registry=groups(); auto it=registry.find({getSystemParent(),groupIndex});
        if(it!=registry.end() && it->second.expired()) registry.erase(it);
    }
};
class NetworkOrifice : public AlgebraicQ {
    const bool linear;
    Port *p[2]; double *head[2],*flow[2],*wave[2],*z[2],*g,*cq,*rho,*area;
public:
    bool differentialLaw() const override { return true; }
    explicit NetworkOrifice(bool isLinear):linear(isLinear){}
    static Component* Linear(){return new NetworkOrifice(true);}
    static Component* Turbulent(){return new NetworkOrifice(false);}
    void configure() override {
        p[0]=addPowerPort("P1","NodeHydraulic");p[1]=addPowerPort("P2","NodeHydraulic");
        if(linear) addInputVariable("Kc","Linear conductance","m^3/s/Pa",1e-9,&g);
        else {
            addInputVariable("C_q","Flow coefficient","",.67,&cq);
            addInputVariable("rho","Density","kg/m^3",870,&rho);
            addInputVariable("A","Opening area","m^2",1e-5,&area);
        }
    }
    void initialize() override {
        for(int i=0;i<2;i++) {
            head[i]=getSafeNodeDataPtr(p[i],NodeHydraulic::Pressure); flow[i]=getSafeNodeDataPtr(p[i],NodeHydraulic::Flow);
            wave[i]=getSafeNodeDataPtr(p[i],NodeHydraulic::WaveVariable); z[i]=getSafeNodeDataPtr(p[i],NodeHydraulic::CharImpedance);
        }
        simulateOneTimestep();
    }
    void calculate() override {
        const double dp=waveDifference(wave[0],wave[1]),impedance=*z[0]+*z[1];
        const double gain=linear?*g:*cq*std::abs(*area)*std::sqrt(2/ *rho);
        if (!std::isfinite(gain) || gain<0 || impedance<0) {stopSimulation("Invalid implicit orifice law");return;}
        double q=0;
        if (gain>0 && dp!=0) {
            q=linear ? dp/(impedance+1/gain) :
                2*dp/(impedance+std::hypot(impedance,2*std::sqrt(std::abs(dp))/gain));
        }
        *flow[0]=-q;*flow[1]=q;
        *head[0]=*wave[0]-*z[0]*q;*head[1]=*wave[1]+*z[1]*q;
        HydraulicPortFault fault;
        fault.observe("P1",*head[0],-q);fault.observe("P2",*head[1],q);fault.stop(*this, isTrial());
    }
};
} // namespace teaching_network
