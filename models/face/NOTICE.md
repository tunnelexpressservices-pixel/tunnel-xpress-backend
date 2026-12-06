# Face models

Used by the rider document checker (`src/lib/documentCheck/faces.ts`) to compare a rider's selfie with the portrait on their ID. Both come from the OpenCV model zoo (https://github.com/opencv/opencv_zoo), unchanged, and both may be used commercially.

| File | What it does | Licence | Source |
| --- | --- | --- | --- |
| `face_detection_yunet_2023mar.onnx` | Finds faces and the eyes, nose and mouth in each (YuNet) | MIT, Copyright (c) 2020 Shiqi Yu | `models/face_detection_yunet` |
| `face_recognition_sface_2021dec.onnx` | Turns a face into 128 numbers for comparing (SFace) | Apache License 2.0 | `models/face_recognition_sface` |

The licence texts are in the source folders named above.

They run on our own server with ONNX Runtime (MIT). No photo is sent to any outside service.
