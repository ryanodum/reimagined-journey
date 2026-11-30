"""Rebuild the distributed ONNX graph from the original BSD-licensed SqueezeNet 1.1 Caffe weights."""
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from math import prod
import sys
import onnx
from onnx import helper, TensorProto

SOURCE_SHA256 = "72b912ace512e8621f8ff168a7d72af55910d3c7c9445af8dfbff4c2ee960142"

def integer(payload, pos):
    value = 0
    for shift in range(0, 64, 7):
        octet = payload[pos]
        pos += 1
        value |= (octet & 127) << shift
        if octet < 128:
            return value, pos
    raise ValueError("Invalid protobuf varint")

def fields(payload):
    """Read the bounded subset of protobuf wire types used by Caffe NetParameter."""
    pos = 0
    result = defaultdict(list)
    while pos < len(payload):
        key, pos = integer(payload, pos)
        number, wire = divmod(key, 8)
        if wire == 0:
            value, pos = integer(payload, pos)
        elif wire in (1, 2, 5):
            if wire == 2:
                size, pos = integer(payload, pos)
            else:
                size = 8 if wire == 1 else 4
            value = payload[pos:pos + size]
            if len(value) != size:
                raise ValueError("Truncated Caffe layer")
            pos += size
        else:
            raise ValueError("Unexpected Caffe wire type")
        result[number].append(value)
    return result

def main():
    source = Path(sys.argv[1]).read_bytes()
    if sha256(source).hexdigest() != SOURCE_SHA256:
        raise SystemExit("Source weights differ from SqueezeNet 1.1")
    weights = {}
    for payload in fields(source)[100]:
        layer = fields(payload)
        if layer[2][0] != b"Convolution":
            continue
        name = layer[1][0].decode()
        constants = []
        for index, blob in enumerate(layer[7]):
            record = fields(blob)
            shape = fields(record[7][0])[1][0]
            dims, pos = [], 0
            while pos < len(shape):
                dim, pos = integer(shape, pos)
                dims.append(dim)
            data = record[5][0]
            if len(data) != prod(dims) * 4:
                raise ValueError("Invalid filter shape")
            constants.append(helper.make_tensor(name + ("_weight" if index == 0 else "_bias"), TensorProto.FLOAT, dims, data, raw=True))
        weights[name] = constants

    nodes, initializers = [], []
    def conv(name, image, stride=1, pad=0):
        weight, bias = weights.pop(name)
        initializers.extend([weight, bias])
        nodes.append(helper.make_node("Conv", [image, weight.name, bias.name], [name+"_conv"],
                                      strides=[stride, stride], pads=[pad]*4))
        nodes.append(helper.make_node("Relu", [name+"_conv"], [name]))
        return name

    def pool(name, image):
        nodes.append(helper.make_node("MaxPool", [image], [name], kernel_shape=[3,3], strides=[2,2], ceil_mode=1))
        return name

    image = pool("pool1", conv("conv1", "image", stride=2))
    for n in range(2, 10):
        name = "fire" + str(n)
        squeezed = conv(name+"/squeeze1x1", image)
        e1 = conv(name+"/expand1x1", squeezed)
        e3 = conv(name+"/expand3x3", squeezed, pad=1)
        nodes.append(helper.make_node("Concat", [e1, e3], [name], axis=1))
        image = pool("pool"+str(n), name) if n in (3,5) else name
    last = conv("conv10", image)
    if weights:
        raise ValueError("Unconsumed Caffe layers")
    nodes.extend([helper.make_node("GlobalAveragePool", [last], ["averages"]),
                  helper.make_node("Flatten", ["averages"], ["scores"], axis=1),
                  helper.make_node("Softmax", ["scores"], ["probabilities"], axis=1)])
    graph = helper.make_graph(nodes, "SqueezeNet v1.1", [helper.make_tensor_value_info("image",TensorProto.FLOAT,[1,3,227,227])],
                              [helper.make_tensor_value_info("probabilities",TensorProto.FLOAT,[1,1000])], initializers)
    model = helper.make_model(graph,producer_name="Fieldwork SqueezeNet converter",opset_imports=[helper.make_opsetid("",13)])
    model.ir_version = 8
    onnx.checker.check_model(model)
    destination = Path(__file__).with_name("squeezenet-1.1.onnx")
    destination.write_bytes(model.SerializeToString(deterministic=True))
    print(sha256(destination.read_bytes()).hexdigest())

if __name__ == "__main__":
    main()
