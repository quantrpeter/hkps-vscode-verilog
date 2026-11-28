module alu (
  input  [7:0] a,
  input  [7:0] b,
  output [8:0] sum
);
  assign sum = a + b;
endmodule

module mid (
  input  clk,
  output [8:0] y
);
  wire [7:0] a;
  wire [7:0] b;
  alu u_alu (
    .a(a),
    .b(b),
    .sum(y)
  );
endmodule

module top (
  input  clk,
  output [8:0] result
);
  mid u_mid (
    .clk(clk),
    .y(result)
  );
endmodule
