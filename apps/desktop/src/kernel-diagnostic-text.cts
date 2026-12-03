// Known model limits stay distinct from hydraulic pressure-floor events.
const nativeReasons: Readonly<Record<string, string>> = {
  'Additional kernel faults omitted': '同一子步的故障超过八条，无法确认全为低压。完整内核日志保留在本次运行目录。',
  'Accumulator H requires strictly positive absolute pressure': '蓄能器 H 口达到零绝压，已越过气体模型的正绝压范围。',
  'Accumulator ideal gas pressure exceeds 20 MPa absolute teaching domain':
    '蓄能器气体压力无效或超出 20 MPa 绝压上限，请检查预充压力与充油量。',
  'Invalid accumulator gas/initial inventory parameters':
    '蓄能器预充参数或初始油量无效，请核对总容积、气体指数和最小气体容积分数。',
  'Accumulator minimum gas volume exceeded; unsupported compression':
    '蓄能器剩余气体容积低于设定下限，请检查充油量和限压。',
  'Invalid accumulator boundary': '蓄能器 H 口传入的压力波或液阻无效。',
  'Invalid teaching actuator effort': '执行器计算出的合力或转矩不是有限数值。',
  'Invalid teaching actuator design or initial state': '执行器质量或惯量、阻尼、行程或初始位置与速度不符合模型范围。',
  'Invalid teaching actuator sweep or cushion': '执行器扫掠排量、有效面积或端部缓冲开口无效。',
  'Invalid teaching actuator spring or fluid': '请核对执行器的弹簧刚度、预紧力、油液密度和缓冲流量系数。',
  'Invalid teaching actuator TLM boundary': '执行器油口的压力波或传入液阻无效。',
  'Invalid teaching actuator speed': '执行器速度求解产生非有限数值，请检查惯量、负载与阻尼。',
  'Cavity cylinder requires connected chambers and positive physical volume':
    '液压缸续算需要已连接的两腔、正的有效面积、死容积和体积模量。',
  'Invalid cavity cylinder mechanical boundary': '液压缸的位移、速度或等效质量超出模型范围。',
  'Cavity cylinder outside finite moving-chamber inventory':
    '液压缸移动油腔的缺油量达到容积上限，或流量收支出现非有限数值。',
  'Invalid directional valve input': '请核对换向阀指令、阀芯行程、开口面积及流量系数。',
  'Invalid directional valve mask': '换向阀当前阀位包含无效的油口连通设置。',
  'Unsupported nonmatching directional paths': '同一阀位的通路组合超出该换向阀模型范围。',
  'Invalid divider/combiner design': '请核对分流集流阀的分流比、通流面积与同步修正设置。',
  'Invalid hysteretic pressure component design': '接通压力必须大于复位压力，请同时核对卸荷通流参数。',
  'Invalid analog pressure range': '压力信号量程上限必须高于下限。',
  'Invalid motor displacement voltage or range': '马达排量控制电压或允许排量范围无效。',
  'Invalid load/flow control parameters': '请核对调速或平衡阀的计量开口、补偿压差、先导比和流量系数。',
  'Invalid load/flow control boundary': '调速或平衡阀的油口压力波或液阻无效。',
  'Invalid manifold valve input': '请核对换向阀的阀位指令、阀芯行程、通流面积和油液参数。',
  'Invalid pilot series port connection': '液控单向阀的控制口或负载口连接与串联方向不符。',
  'Invalid pilot series valve parameters or connection': '请核对液控阀的开口面积、开启压差、先导比及串联油口。',
  'Invalid manifold TLM boundary': '换向阀连接油口的压力波或液阻无效。',
  'Invalid manifold connectivity mask': '当前换向阀阀位的连通设置无效。',
  'Manifold path outside available ports': '阀位通路引用了该阀体没有的油口。',
  'Pilot series requires a two-port spool path': '液控单向阀串联工况需要该阀位采用两口通路。',
  'Cross-connected lock work ports': '液压锁两侧工作口互相连通，请核对 A、B 主油路和交叉先导线。',
  'Manifold internal mass balance did not converge': '当前阀位内部各支路流量未能满足质量守恒。',
  'Motor cavity requires a positive declared volume and valid liquid compliance':
    '固定油腔需要连接端口、正的油液容积和体积模量，以及有效阻尼。',
  'Motor cavity received a non-finite port value': '固定油腔收到非有限的压力或流量。',
  'Motor cavity outside declared fixed-volume inventory domain':
    '固定油腔的缺油量达到声明容积，或油量收支产生非有限数值。',
  'Cavity motor produced a non-finite state': '马达的运动或油口状态产生非有限数值。',
  'Invalid teaching oil storage': '请检查油腔的声明容积、体积模量和初始压力。',
  'Teaching oil storage outside finite liquid/cavity domain': '油腔的缺油量达到声明容积，或油量收支产生非有限数值。',
  'Invalid motor displacement curve coefficients': '请检查马达排量曲线的分段与系数。',
  'Invalid voltage for motor pressure curve': '马达压力曲线收到无效的控制电压。',
  'Non-finite motor curve pressure': '马达排量曲线收到非有限压差。',
  'Invalid shock relief and makeup parameters': '请核对两侧冲击溢流设定、补油开启压差和通流面积。',
  'Invalid passive pressure component boundary': '阀组的油口压力波或传入液阻无效。',
  'Invalid pilot relief parameters': '请核对先导式溢流阀的设定压差、先导节流及主阀弹簧参数。',
  'Invalid pressure logic valve parameters': '压力逻辑阀的设定值、调节带或开口参数无效。',
  'Invalid pressure logic valve TLM boundary': '压力逻辑阀收到无效的油口压力波或液阻。',
  'Invalid pressure control parameters': '请核对压力控制阀的调节压差、开口、先导比和油液参数。',
  'Invalid pressure control TLM boundary': '压力控制阀的油口压力波或液阻无效。',
  'Pilot check cannot sustain full opening; motion-control regime unsupported':
    '先导压力不足以保持液控单向阀全开，当前模型无法求解这一部分开启工况。',
  'Invalid shuttle parameters': '请核对逻辑阀的切换压差、开口面积和流量系数。',
  'Invalid shuttle TLM boundary': '逻辑阀的油口压力波或液阻无效。',
};
export function nativeReasonText(reason: string): string {
  return nativeReasons[reason] ?? reason;
}
